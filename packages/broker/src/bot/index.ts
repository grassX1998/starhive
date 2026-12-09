export { WorkspaceBotRegistryService, type ListBotsOptions } from './registry.js'
export {
  BotInstanceStore,
  BotManager,
  type BotDispatchTaskInput,
  type BotInstanceMeta,
  type BotManagerDeps,
} from './manager.js'
export {
  EphemeralSshCredentialStore,
  execSshWithAskpass,
  redactSshSecrets,
  type EphemeralSshCredential,
  type SshExecResult,
} from './sshAskpass.js'
export {
  StarhiveOnboardingService,
  type SshRunnerFn,
  type StarhiveOnboardingServiceDeps,
} from './starhiveTools.js'
export { createBrokerBotBundle, type BrokerBotBundle, type CreateBrokerBotBundleInput } from './wireBroker.js'
