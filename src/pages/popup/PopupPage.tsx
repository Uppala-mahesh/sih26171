import { useAgentRunner } from '../../features/agent-runner/model'
import { ChatShell } from '../../widgets/chat-shell/ChatShell'

export function PopupPage() {
  const agent = useAgentRunner()

  return (
    <ChatShell
      extensionReady={agent.extensionReady}
      isRunning={agent.isRunning}
      messages={agent.messages}
      mode={agent.mode}
      effort={agent.effort}
      agentMode={agent.agentMode}
      error={agent.error}
      statusText={agent.statusText}
      task={agent.task}
      maskedScreenshot={agent.maskedScreenshot}
      maskedCount={agent.maskedCount}
      pageLine={agent.pageLine}
      hasPage={agent.hasPage}
      masking={agent.masking}
      blocked={agent.blocked}
      history={agent.history}
      onClearHistory={agent.clearHistory}
      pending={agent.pending}
      preApprove={agent.preApprove}
      onPreApproveChange={agent.setPreApprove}
      onApprove={agent.approve}
      onApproveAll={agent.approveAll}
      onDeny={agent.deny}
      onCancel={agent.cancel}
      onNewChat={agent.startNewChat}
      onDetach={agent.detach}
      isDetached={agent.isDetached}
      onModeChange={agent.setMode}
      onEffortChange={agent.setEffort}
      onAgentModeChange={agent.setAgentMode}
      onDismissError={agent.dismissError}
      onSubmit={agent.runAgent}
      onTaskChange={agent.updateTask}
      localModelStatus={agent.localModelStatus}
      reasoningProvider={agent.reasoningProvider}
      reasoningModel={agent.reasoningModel}
      modelChain={agent.modelChain}
      modelOnline={agent.modelOnline}
    />
  )
}
