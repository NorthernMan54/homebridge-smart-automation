import type { AverageTemperatureConfig, ChristmasLightsConfig, DoorAjarConfig, HumidityControlConfig, SecuritySystemConfig, SmartAutomationConfig, SmartAutomationMonitor, SmartAutomationRulesEngine, SmartLightGroupConfig } from './smart-automation.interfaces.js'

import type { SmartAutomationLogger } from './smart-automation.logger.js'
import { AverageTemperatureRulesEngine } from './rules/average-temperature.rules-engine.js'
import { CHRISTMAS_PATTERNS, ChristmasLightsRulesEngine, clampBrightness, clampStepSeconds } from './rules/christmas-lights.rules-engine.js'
import { clampMinutes, DoorAjarRulesEngine } from './rules/door-ajar.rules-engine.js'
import { clampHumidity, HumidityControlRulesEngine } from './rules/humidity-control.rules-engine.js'
import { SECURITY_DISARMED, SECURITY_NO_FAULT, SecuritySystemRulesEngine } from './rules/security-system.rules-engine.js'
import { SmartLightGroupRulesEngine } from './rules/smart-light-group.rules-engine.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import { HapSmartAutomationAccessoryController } from './smart-automation-accessory.controller.js'
import { createSmartAutomationLogger } from './smart-automation.logger.js'

export class SmartAutomationPlatform {
  private readonly accessories = new Map<string, any>()
  private stopped = false
  private readonly monitors: SmartAutomationMonitor[] = []
  private readonly accessoryController: HapSmartAutomationAccessoryController
  private readonly log: SmartAutomationLogger

  constructor(
    homebridgeLog: any,
    private readonly config: { debug?: boolean, smartAutomations?: SmartAutomationConfig[] },
    private readonly api: any,
  ) {
    this.log = createSmartAutomationLogger(homebridgeLog, this.config.debug === true)
    const monitoredUniqueIds = new Set(this.getAutomations()
      .filter(automation => automation.enabled)
      .flatMap(automation => automation.type === 'humidity-control'
        ? [...automation.uniqueIds, automation.targetUniqueId].filter(Boolean)
        : automation.uniqueIds))
    this.accessoryController = new HapSmartAutomationAccessoryController(this.api?.user?.configPath?.(), this.log, monitoredUniqueIds)
    this.log.info(`Smart Automation debug logging is ${this.config.debug ? 'enabled' : 'disabled'}.`)
    this.api.on('didFinishLaunching', () => {
      this.initialise().catch((error: any) => {
        // An unhandled rejection from here would take the bridge down rather
        // than leaving the rest of Homebridge running
        this.log.warn(`Failed to start the Smart Automation engine: ${error?.message || error}`)
      })
    })
    this.api.on('shutdown', () => {
      this.stopped = true
      this.monitors.forEach(monitor => monitor.stop())
      this.accessoryController.stop()
    })
  }

  public configureAccessory(accessory: any) {
    this.accessories.set(accessory.UUID, accessory)
  }

  private async initialise() {
    await this.accessoryController.start()
    if (this.stopped) {
      return
    }
    const newAccessories: any[] = []
    const existingAccessories: any[] = []
    const desiredUuids = new Set<string>()

    const automations = this.getAutomations()
    let publishedAccessories = 0
    this.log.info(`Starting engine with ${automations.length} configured automation${automations.length === 1
      ? ''
      : 's'}.`)

    for (const automation of automations) {
      if (automation.type === 'humidity-control') {
        // It publishes nothing, so a disabled rule has nothing further to set up.
        // Its accessories may still be monitored on behalf of an enabled rule.
        if (!automation.enabled) {
          this.log.debug(`${automation.name}: disabled, so humidity is not being watched.`)
          continue
        }
        this.log.info(`${automation.name}: watching humidity above ${automation.onHumidity}% and below ${automation.offHumidity}%.`)
        this.log.debug(`${automation.name}: configuration id=${automation.id}, type=${automation.type}, sensor=${automation.uniqueIds[0]}, target=${automation.targetUniqueId}.`)
        const monitor = new HumidityControlRulesEngine(automation, this.accessoryController, this.log)
        this.monitors.push(monitor)
        monitor.start(() => undefined)
        continue
      }

      const uuid = this.api.hap.uuid.generate(`smart-automation:${automation.id}`)
      const existing = this.accessories.get(uuid)
      const PlatformAccessory = this.api.platformAccessory
      const accessory = existing || new PlatformAccessory(automation.name, uuid)
      desiredUuids.add(uuid)

      if (automation.type === 'door-ajar') {
        this.log.info(`${automation.name}: watching one door, alerting after ${clampMinutes(automation.openMinutes, 5)} minutes and repeating every ${clampMinutes(automation.repeatMinutes, 5)}.`)
        this.log.debug(`${automation.name}: configuration id=${automation.id}, type=${automation.type}, enabled=${automation.enabled}, door=${automation.uniqueIds[0]}.`)
        this.configureAjarSensor(accessory, automation)
      } else if (automation.type === 'average-temperature') {
        this.log.info(`${automation.name}: averaging ${automation.uniqueIds.length} temperature sensor${automation.uniqueIds.length === 1
          ? ''
          : 's'} and removing sensors after ${clampMinutes(automation.removeAfterMinutes, 30)} minutes without an update.`)
        this.log.debug(`${automation.name}: configuration id=${automation.id}, type=${automation.type}, sensors=[${automation.uniqueIds.join(', ')}].`)
        this.configureAverageTemperatureSensor(accessory, automation)
      } else if (automation.type === 'security-system') {
        this.log.info(`${automation.name}: monitoring ${automation.uniqueIds.length} contact and motion sensor${automation.uniqueIds.length === 1
          ? ''
          : 's'}.`)
        this.configureSecuritySystem(accessory, automation)
      } else if (automation.type === 'christmas-lights') {
        this.log.info(`${automation.name}: ${automation.pattern} pattern on ${automation.uniqueIds.length} light${automation.uniqueIds.length === 1
          ? ''
          : 's'}, stepping every ${automation.stepSeconds}s.`)
        this.configureChristmasLights(accessory, automation)
      } else {
        const rulesEngine = this.createRulesEngine(automation)
        this.log.info(`${automation.name}: configured ${automation.lightbulbType} trigger light for ${automation.uniqueIds.length} group light${automation.uniqueIds.length === 1
          ? ''
          : 's'}.`)
        this.log.debug(`${automation.name}: configuration id=${automation.id}, type=${automation.type}, publishedLight=${automation.lightbulbType}, enabled=${automation.enabled}, lights=[${automation.uniqueIds.join(', ')}].`)
        this.configureTriggerLightbulb(accessory, automation, rulesEngine)
      }

      this.accessories.set(uuid, accessory)
      publishedAccessories++
      ;(existing ? existingAccessories : newAccessories).push(accessory)
      this.log.debug(`${automation.name}: ${existing ? 'restored cached' : 'created new'} accessory; uuid=${uuid}.`)
    }

    const staleAccessories = [
      ...this.accessories.entries(),
    ]
      .filter(([uuid]) => !desiredUuids.has(uuid))
      .map(([, accessory]) => accessory)
    staleAccessories.forEach((accessory) => {
      this.log.debug(`Removing stale trigger light ${accessory.displayName || accessory.UUID}; uuid=${accessory.UUID}.`)
      this.accessories.delete(accessory.UUID)
    })

    if (newAccessories.length) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, newAccessories)
    }
    if (existingAccessories.length) {
      this.api.updatePlatformAccessories(existingAccessories)
    }
    if (staleAccessories.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, staleAccessories)
    }

    this.log.info(`Engine ready; published ${publishedAccessories} automation accessor${publishedAccessories === 1
      ? 'y'
      : 'ies'} and started ${this.monitors.length} monitor${this.monitors.length === 1
      ? ''
      : 's'}.`)
  }

  private createRulesEngine(automation: SmartLightGroupConfig): SmartAutomationRulesEngine {
    return new SmartLightGroupRulesEngine(automation, this.accessoryController, this.log)
  }

  private configureTriggerLightbulb(
    accessory: any,
    automation: SmartLightGroupConfig,
    rulesEngine: SmartAutomationRulesEngine,
  ) {
    const { Characteristic, Service } = this.api.hap
    accessory.displayName = automation.name
    accessory.context.automationId = automation.id

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, PLUGIN_NAME)
      .setCharacteristic(Characteristic.Model, 'Smart Automation Light')
      .setCharacteristic(Characteristic.SerialNumber, automation.id)

    const legacySwitchService = accessory.getService(Service.Switch)
    if (legacySwitchService) {
      accessory.removeService(legacySwitchService)
    }

    const lightService = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb)
    lightService.setCharacteristic(Characteristic.Name, automation.name)
    const passThroughCharacteristics = this.configureLightbulbCharacteristics(accessory, lightService, automation, rulesEngine)

    const onCharacteristic = lightService.getCharacteristic(Characteristic.On)
    onCharacteristic.removeAllListeners('set')
    onCharacteristic.onSet(async (value: boolean) => {
      if (!(automation.enabled ?? true)) {
        onCharacteristic.updateValue(false)
        return
      }
      this.log.info(`${automation.name}: trigger light received ${value ? 'On' : 'Off'}.`)
      await rulesEngine.setOn(Boolean(value))
      if (value) {
        for (const passThrough of passThroughCharacteristics) {
          const passThroughValue = accessory.context.lightbulbValues[passThrough.uuid]
          this.log.info(`${automation.name}: applying published ${passThrough.type}=${String(passThroughValue)} after On.`)
          await rulesEngine.setCharacteristic(
            passThrough.type,
            passThroughValue,
          )
        }
      }
    })

    if (!(automation.enabled ?? true)) {
      onCharacteristic.updateValue(false)
    }
  }

  /**
   * Publish the "door left ajar" contact sensor and start watching the door.
   *
   * A contact sensor rather than a switch, because HomeKit lets a contact
   * sensor opening be an automation trigger directly — which is the whole
   * point of the rule: the user wires "when this opens, notify me".
   * @param accessory - the platform accessory to publish on
   * @param automation - the configured rule
   */
  private configureAjarSensor(accessory: any, automation: DoorAjarConfig) {
    const { Characteristic, Service } = this.api.hap
    accessory.displayName = automation.name
    accessory.context.automationId = automation.id

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, PLUGIN_NAME)
      .setCharacteristic(Characteristic.Model, 'Smart Automation Door Ajar')
      .setCharacteristic(Characteristic.SerialNumber, automation.id)

    // A cached accessory that used to be a light group must not keep its light
    const legacyLightService = accessory.getService(Service.Lightbulb)
    if (legacyLightService) {
      accessory.removeService(legacyLightService)
    }

    const sensor = accessory.getService(Service.ContactSensor) || accessory.addService(Service.ContactSensor)
    sensor.setCharacteristic(Characteristic.Name, automation.name)

    const publish = (tripped: boolean) => {
      sensor.updateCharacteristic(
        Characteristic.ContactSensorState,
        tripped
          ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
          : Characteristic.ContactSensorState.CONTACT_DETECTED,
      )
    }

    if (!(automation.enabled ?? true)) {
      publish(false)
      this.log.debug(`${automation.name}: disabled, so the door is not being watched.`)
      return
    }

    const monitor = new DoorAjarRulesEngine(automation, this.accessoryController, this.log)
    this.monitors.push(monitor)
    monitor.start(publish)
  }

  private configureAverageTemperatureSensor(accessory: any, automation: AverageTemperatureConfig) {
    const { Characteristic, Service } = this.api.hap
    accessory.displayName = automation.name
    accessory.context.automationId = automation.id

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, PLUGIN_NAME)
      .setCharacteristic(Characteristic.Model, 'Smart Automation Average Temperature')
      .setCharacteristic(Characteristic.SerialNumber, automation.id)

    const legacyLightService = accessory.getService(Service.Lightbulb)
    if (legacyLightService) {
      accessory.removeService(legacyLightService)
    }
    const legacyContactService = accessory.getService(Service.ContactSensor)
    if (legacyContactService) {
      accessory.removeService(legacyContactService)
    }

    const sensor = accessory.getService(Service.TemperatureSensor) || accessory.addService(Service.TemperatureSensor)
    sensor.setCharacteristic(Characteristic.Name, automation.name)
    const publish = (value: number) => sensor.updateCharacteristic(Characteristic.CurrentTemperature, value)

    if (!(automation.enabled ?? true)) {
      this.log.debug(`${automation.name}: disabled, so its average is not being calculated.`)
      return
    }

    const monitor = new AverageTemperatureRulesEngine(automation, this.accessoryController, this.log)
    this.monitors.push(monitor)
    monitor.start(publish)
  }

  private configureSecuritySystem(accessory: any, automation: SecuritySystemConfig) {
    const { Characteristic, Service } = this.api.hap
    accessory.displayName = automation.name
    accessory.context.automationId = automation.id

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, PLUGIN_NAME)
      .setCharacteristic(Characteristic.Model, 'Smart Automation Security System')
      .setCharacteristic(Characteristic.SerialNumber, automation.id)

    for (const legacyType of [Service.Lightbulb, Service.ContactSensor, Service.TemperatureSensor]) {
      const legacyService = accessory.getService(legacyType)
      if (legacyService) {
        accessory.removeService(legacyService)
      }
    }

    const service = accessory.getService(Service.SecuritySystem) || accessory.addService(Service.SecuritySystem)
    service.setCharacteristic(Characteristic.Name, automation.name)
    const current = service.getCharacteristic(Characteristic.SecuritySystemCurrentState)
    const target = service.getCharacteristic(Characteristic.SecuritySystemTargetState)
    const fault = service.getCharacteristic(Characteristic.StatusFault)
    target.removeAllListeners('set')

    if (!(automation.enabled ?? true)) {
      this.log.debug(`${automation.name}: disabled, so it stays disarmed and its sensors are not being watched.`)
      accessory.context.securitySystemTargetState = SECURITY_DISARMED
      current.updateValue(SECURITY_DISARMED)
      target.updateValue(SECURITY_DISARMED)
      fault.updateValue(SECURITY_NO_FAULT)
      target.onSet(async () => {
        target.updateValue(SECURITY_DISARMED)
      })
      return
    }

    const engine = new SecuritySystemRulesEngine(automation, this.accessoryController, this.log)
    const publish = (state: number) => current.updateValue(state)

    target.onSet(async (value: number) => {
      const actualState = await engine.setTargetState(Number(value))
      accessory.context.securitySystemTargetState = actualState
      if (actualState !== Number(value)) {
        target.updateValue(actualState)
      }
    })

    this.monitors.push(engine)
    engine.start(publish, value => fault.updateValue(value))
    // The engine always starts Disarmed, so show that on both characteristics
    // until the saved state has been re-applied, then mirror the engine's answer.
    const savedState = Number(accessory.context.securitySystemTargetState ?? SECURITY_DISARMED)
    target.updateValue(SECURITY_DISARMED)
    void engine.setTargetState(savedState, { restoring: true }).then((actualState) => {
      accessory.context.securitySystemTargetState = actualState
      target.updateValue(actualState)
    })
  }

  /**
   * Publish the on/off light that runs a Christmas light pattern while on.
   *
   * It always starts off after a restart, so the lights are never left
   * cycling with nothing saved to restore them to.
   * @param accessory - the platform accessory to publish on
   * @param automation - the configured rule
   */
  private configureChristmasLights(accessory: any, automation: ChristmasLightsConfig) {
    const { Characteristic, Service } = this.api.hap
    accessory.displayName = automation.name
    accessory.context.automationId = automation.id

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, PLUGIN_NAME)
      .setCharacteristic(Characteristic.Model, 'Smart Automation Christmas Lights')
      .setCharacteristic(Characteristic.SerialNumber, automation.id)

    // Early betas published a Switch, which a cached accessory may still carry
    for (const legacyType of [
      Service.Switch,
      Service.ContactSensor,
      Service.TemperatureSensor,
      Service.SecuritySystem,
    ]) {
      const legacyService = accessory.getService(legacyType)
      if (legacyService) {
        accessory.removeService(legacyService)
      }
    }

    const service = accessory.getService(Service.Lightbulb) || accessory.addService(Service.Lightbulb)
    service.setCharacteristic(Characteristic.Name, automation.name)
    // On/off only: a cached light group may have left colour or dimming behind
    for (const extra of [
      Characteristic.Brightness,
      Characteristic.Hue,
      Characteristic.Saturation,
      Characteristic.ColorTemperature,
    ]) {
      const existing = service.characteristics.find((characteristic: any) => characteristic.UUID === extra.UUID)
      if (existing) {
        service.removeCharacteristic(existing)
      }
    }
    const on = service.getCharacteristic(Characteristic.On)
    on.removeAllListeners('set')
    on.updateValue(false)

    if (!(automation.enabled ?? true)) {
      on.onSet(async () => {
        on.updateValue(false)
      })
      return
    }

    const engine = new ChristmasLightsRulesEngine(automation, this.accessoryController, this.log)
    this.monitors.push({
      start: () => undefined,
      stop: () => engine.stop(),
    })
    on.onSet(async (value: boolean) => {
      this.log.info(`${automation.name}: light received ${value ? 'On' : 'Off'}.`)
      await engine.setOn(Boolean(value))
      if (Boolean(value) !== engine.isRunning()) {
        on.updateValue(engine.isRunning())
      }
    })
  }

  private configureLightbulbCharacteristics(
    accessory: any,
    lightService: any,
    automation: SmartLightGroupConfig,
    rulesEngine: SmartAutomationRulesEngine,
  ): Array<{ type: string, uuid: string }> {
    const { Characteristic } = this.api.hap
    const optionalCharacteristics = [
      { defaultValue: 100, hapType: Characteristic.Brightness, type: 'Brightness' },
      { defaultValue: 0, hapType: Characteristic.Hue, type: 'Hue' },
      { defaultValue: 0, hapType: Characteristic.Saturation, type: 'Saturation' },
      { defaultValue: 140, hapType: Characteristic.ColorTemperature, type: 'ColorTemperature' },
    ]
    const characteristicTypes = {
      'dimmable': ['Brightness'],
      'colour': ['Brightness', 'Hue', 'Saturation'],
      'temperature': ['Brightness', 'ColorTemperature'],
      'on-off': [],
    }
    const desiredTypes = new Set(characteristicTypes[automation.lightbulbType])
    accessory.context.lightbulbValues ||= {}

    for (const definition of optionalCharacteristics) {
      const existing = lightService.characteristics.find(characteristic => characteristic.UUID === definition.hapType.UUID)
      if (!desiredTypes.has(definition.type)) {
        if (existing) {
          this.log.debug(`${automation.name}: removing published ${existing.displayName || existing.UUID} characteristic (${existing.UUID}).`)
          lightService.removeCharacteristic(existing)
        }
        continue
      }

      const characteristic = lightService.getCharacteristic(definition.hapType)
      accessory.context.lightbulbValues[definition.hapType.UUID] ??= definition.defaultValue
      this.log.debug(`${automation.name}: publishing ${characteristic.displayName || definition.hapType.UUID} characteristic (${definition.hapType.UUID}) with value ${String(accessory.context.lightbulbValues[definition.hapType.UUID])}.`)
      characteristic.removeAllListeners('get')
      characteristic.removeAllListeners('set')
      characteristic.onGet(() => accessory.context.lightbulbValues[definition.hapType.UUID])
      characteristic.onSet(async (value: string | number | boolean) => {
        const previousValue = accessory.context.lightbulbValues[definition.hapType.UUID]
        this.log.info(`${automation.name}: published ${definition.type} received ${String(value)}.`)
        this.log.debug(`${automation.name}: published ${characteristic.displayName || definition.hapType.UUID} changed ${String(previousValue)} -> ${String(value)}.`)
        accessory.context.lightbulbValues[definition.hapType.UUID] = value
        await rulesEngine.setCharacteristic(definition.type, value)
      })
    }

    return optionalCharacteristics
      .filter(definition => desiredTypes.has(definition.type))
      .map(definition => ({ type: definition.type, uuid: definition.hapType.UUID }))
  }

  private getAutomations(): SmartAutomationConfig[] {
    const automations = Array.isArray(this.config.smartAutomations)
      ? this.config.smartAutomations
      : []
    return automations
      .filter(automation => [
        'smart-light-group',
        'door-ajar',
        'humidity-control',
        'average-temperature',
        'security-system',
        'christmas-lights',
      ].includes(automation?.type) && typeof automation.id === 'string')
      .map((automation) => {
        const shared = {
          ...automation,
          uniqueIds: [
            ...new Set(automation.uniqueIds || []),
          ].filter(Boolean),
          enabled: automation.enabled ?? true,
        }

        if (automation.type === 'door-ajar') {
          return {
            ...shared,
            name: automation.name?.trim() || 'Door Left Ajar',
            // Only one door per rule, so extra ids are dropped rather than
            // silently watching whichever happened to be first
            uniqueIds: shared.uniqueIds.slice(0, 1),
            openMinutes: clampMinutes(automation.openMinutes, 5),
            repeatMinutes: clampMinutes(automation.repeatMinutes, 5),
          } as DoorAjarConfig
        }

        if (automation.type === 'humidity-control') {
          const onHumidity = clampHumidity(automation.onHumidity, 60)
          const offHumidity = Math.min(clampHumidity(automation.offHumidity, 50), Math.max(0, onHumidity - 1))
          return {
            ...shared,
            name: automation.name?.trim() || 'Humidity Controlled AC',
            uniqueIds: shared.uniqueIds.slice(0, 1),
            targetUniqueId: automation.targetUniqueId || '',
            onHumidity,
            offHumidity,
          } as HumidityControlConfig
        }

        if (automation.type === 'average-temperature') {
          return {
            ...shared,
            name: automation.name?.trim() || 'Average Temperature',
            removeAfterMinutes: clampMinutes(automation.removeAfterMinutes, 30),
          } as AverageTemperatureConfig
        }

        if (automation.type === 'security-system') {
          return {
            ...shared,
            name: automation.name?.trim() || 'Security System',
            autoBypass: automation.autoBypass === true,
          } as SecuritySystemConfig
        }

        if (automation.type === 'christmas-lights') {
          return {
            ...shared,
            name: automation.name?.trim() || 'Christmas Lights',
            pattern: CHRISTMAS_PATTERNS.includes(automation.pattern)
              ? automation.pattern
              : 'classic',
            stepSeconds: clampStepSeconds(automation.stepSeconds),
            brightness: clampBrightness(automation.brightness),
          } as ChristmasLightsConfig
        }

        return {
          ...shared,
          name: automation.name?.trim() || 'Smart Light Group',
          lightbulbType: [
            'on-off',
            'dimmable',
            'colour',
            'temperature',
          ].includes(automation.lightbulbType)
            ? automation.lightbulbType
            : 'on-off',
        } as SmartLightGroupConfig
      })
      .filter(automation => automation.uniqueIds.length > 0 && (automation.type !== 'humidity-control' || Boolean(automation.targetUniqueId)))
  }
}
