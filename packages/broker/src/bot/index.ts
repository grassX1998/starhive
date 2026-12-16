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
export { BotUiWorkspace, safeBotDirName, type BotUiWorkspaceOptions } from './uiWorkspace.js'
export {
  BotUiProjectDataService,
  isSecretProjectRelativePath,
  type BotUiProjectDataServiceDeps,
} from './uiProjectData.js'
export { BotUiRpcHandler, type BotUiRpcDeps } from './uiRpc.js'
export { BotUiWatcher, type BotUiWatcherOptions } from './uiWatcher.js'
export { BotIdeaStore, type BotIdeaBeginPromoteOutcome, type BotIdeaStoreDeps } from './ideaStore.js'
export {
  BotIdeaRpcHandler,
  buildPromoteIdeaPrompt,
  type BotIdeaRpcDeps,
  type BotIdeaRpcRuntime,
} from './ideaRpc.js'
