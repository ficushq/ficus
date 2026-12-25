import { Routes, Route, Navigate, useLocation } from 'react-router'
import { ASSISTANT_AGENT_ROUTE } from '@ficus/shared'
import { LegacyChatRedirect } from './components/LegacyChatRedirect'
import { AssistantAgentRedirect } from './components/AssistantAgentRedirect'
import { ChatDrawer } from './components/ChatDrawer'
import { SquadsPage } from './components/SquadsPage'
import { ActivityPage } from './components/ActivityPage'
import { SquadDetailPage } from './components/SquadDetailPage'
import { SquadManagerChatPage } from './components/SquadManagerChatPage'
import { SquadConsultantChatPage } from './components/SquadConsultantChatPage'
import { SettingsPage } from './components/SettingsPage'
import { OAuthCallbackPage } from './components/integrations/OAuthCallbackPage'
import { FeedPage } from './components/FeedPage'
import { UpdateBanner } from './components/UpdateBanner'
import { OfflineBanner } from './components/OfflineBanner'
import { StorageBanner } from './components/StorageBanner'
import { MaintenanceBanner } from './components/MaintenanceBanner'
import { AppHeader, MobileBottomNav, DesktopFooter } from './components/AppNav'
import { LoginPage } from './components/LoginPage'
import { AuthUnavailablePage } from './components/auth/AuthUnavailablePage'
import { DemoAccessPage } from './components/auth/DemoAccessPage'
import { TokenRegisterPage } from './components/auth/TokenRegisterPage'
import { AddPasskeyPage } from './components/auth/AddPasskeyPage'
import { FinishAdminSetupPage } from './components/auth/FinishAdminSetupPage'
import { InboxPopup } from './components/InboxPopup'
import { InboxPopupProvider } from './components/InboxPopupProvider'
import { FloatingWindowsProvider } from './components/FloatingWindows'
import { WorkflowReviewDeepLink, WorkflowReviewRoute } from './components/WorkflowReviewModal'
import { ActionsRedirect } from './components/ActionsRedirect'
import { InboxPage } from './components/InboxPage'
import { SchedulesPage } from './components/SchedulesPage'
import { VoiceWorkspacePage } from './components/VoiceWorkspacePage'
import { OnboardingPage } from './components/onboarding/OnboardingPage'
import { OnboardingBanner } from './components/onboarding/OnboardingBanner'
import { ReturnToFarm } from './components/ReturnToFarm'
import { FARM_SIGN_IN_PATH } from './components/navModel'
import { useAuth } from './providers/AuthProvider'
import { useRef } from 'react'
import { useVisualViewportShell } from './hooks/useVisualViewportShell'
import { DesktopNotifications } from './components/DesktopNotifications'
import { NeedsYouNotifications } from './components/NeedsYouNotifications'
import { RecoveryClearedNotice } from './components/RecoveryClearedNotice'
import { ScreenshotFiling } from './components/ScreenshotFiling'
import { useDesktopShellChrome } from './hooks/useDesktopShellChrome'

/** Integration OAuth callbacks: a focused standalone screen, never inside the app shell. */
const OAUTH_CALLBACK_PATHS = new Set([
  '/settings/integrations/oauth/callback',
  '/settings/integrations/oauth/callback/github',
  '/settings/integrations/oauth/callback/linear',
])

export default function App() {
  // Fit the fixed shell to the visible area while a software keyboard is open (see the hook).
  const shellRef = useRef<HTMLDivElement>(null)
  useVisualViewportShell(shellRef)
  // Inside Ficus Desktop with an inset title bar, the header doubles as the window's title bar.
  useDesktopShellChrome()
  const {
    authRequired,
    authStatus,
    authStatusError,
    authStatusLoading,
    retryAuthStatus,
    isAuthenticated,
    needsFirstAdminSetup,
    needsAdminCompletion,
    session,
    loginWithToken,
    logout,
  } = useAuth()
  const location = useLocation()

  // The sign-in mode is unknown until /auth/status answers validly. On failure show the
  // connection error, never a guessed sign-in method; before every other route so a
  // deep link (invite, setup link, the farm) keeps its address and resumes after Retry.
  if (authStatus === null && authStatusError) {
    return (
      <AuthUnavailablePage
        error={authStatusError}
        retrying={authStatusLoading}
        onRetry={() => void retryAuthStatus()}
      />
    )
  }

  // Still checking auth status
  if (authRequired === null || authStatus === null) return null

  // Invite / passkey-recovery deep link. Checked BEFORE the auth gate (the /voice
  // precedent) because the whole point is that the visitor has no session yet — the
  // gate would otherwise swallow the path and render the login page instead. Also
  // checked before the authenticated shell, so an already-signed-in person opening
  // an invite for a DIFFERENT account still lands on the ceremony.
  if (location.pathname === '/register') {
    return <TokenRegisterPage onSuccess={loginWithToken} />
  }
  // A one-time code that adds a passkey at this address (Settings → Account → Passkeys
  // → Add a passkey for another address). Same reasoning: the visitor usually has no
  // session at this address yet, which is why they need the code.
  if (location.pathname === '/add-passkey') {
    return <AddPasskeyPage onSuccess={loginWithToken} />
  }
  // App-store reviewer access on a designated demo instance: same reasoning, the
  // visitor has no session. The page redirects home unless the server opted in.
  if (location.pathname === '/demo') {
    return <DemoAccessPage enabled={authStatus?.demoReviewerAccess === true} />
  }

  // Auth required but not authenticated — show login. `needsFirstAdminSetup` forces
  // the same funnel even when authenticated: the bootstrap instance password is a
  // valid identity, so a refresh mid-setup would otherwise render an adminless shell.
  if (authRequired && (!isAuthenticated || needsFirstAdminSetup)) return <LoginPage />

  // Signed in with the bootstrap instance password while an account still waits for
  // its first admin passkey. That session is nobody, so the shell would half-work
  // (person-scoped actions like connecting GitHub fail); finish setup first.
  if (needsAdminCompletion && session?.firstAdmin) {
    return (
      <FinishAdminSetupPage
        accounts={session.firstAdmin.accounts}
        onSuccess={(firstAdmin) => loginWithToken(firstAdmin)}
        onSignOut={() => void logout()}
      />
    )
  }

  // The farm's sign-in link: the gate above has shown login if needed; go back to the farm.
  if (location.pathname === FARM_SIGN_IN_PATH) return <ReturnToFarm />

  // Returning from a provider's authorization: after the gate above, so the completion runs signed in,
  // but without the header, banners and footer, which only distract from the connection's outcome.
  if (OAUTH_CALLBACK_PATHS.has(location.pathname.replace(/(.)\/$/, '$1'))) return <OAuthCallbackPage />

  if (location.pathname === '/voice') {
    return (
      <>
        <DesktopNotifications />
        <Routes>
          <Route path="/voice" element={<VoiceWorkspacePage />} />
          <Route path="*" element={<Navigate to="/voice" replace />} />
        </Routes>
      </>
    )
  }

  return (
    // The inbox popup's open state, shared by its trigger in the header and the popup below.
    <InboxPopupProvider>
      {/* Floating agent chat windows, stacked with the assistant over every page. */}
      <FloatingWindowsProvider>
        <div
          ref={shellRef}
          data-testid="app-shell"
          className="ficus-app-shell h-full max-h-full overflow-hidden overscroll-none flex flex-col bg-page text-primary"
        >
          <AppHeader />
          <DesktopNotifications />

          {/* PWA status banners — in flow so they can never half-hide under the notch */}
          <UpdateBanner />
          <OfflineBanner />
          <MaintenanceBanner />
          <StorageBanner />
          <OnboardingBanner />

          <div className="relative grow min-h-0 flex flex-col overflow-hidden overscroll-none">
            {/* A new question or review for the signed-in user: a card at the top right of every page */}
            <NeedsYouNotifications />
            <RecoveryClearedNotice />
            <main
              data-testid="app-scroll-container"
              className="ficus-app-main grow min-h-0 flex flex-col overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] max-w-7xl w-full mx-auto p-4 md:pt-6 md:px-6"
            >
              <Routes>
                <Route path="/" element={<FeedPage />} />
                <Route path="/feed" element={<Navigate to="/" replace />} />
                {/* The retired chat page: old bookmarks and sent notifications redirect to the agent's chat. */}
                <Route path="/chat" element={<LegacyChatRedirect />} />
                <Route path="/chat/:agentId" element={<LegacyChatRedirect />} />
                {/* An agent's conversation in the Assistant: the stable link squadless agents and notifications use. */}
                <Route path={ASSISTANT_AGENT_ROUTE} element={<AssistantAgentRedirect />} />
                <Route path="/activity" element={<ActivityPage />} />
                <Route path="/squads" element={<SquadsPage />} />
                <Route path="/squads/:squadId/manager" element={<SquadManagerChatPage />} />
                <Route path="/squads/:squadId/consultant" element={<SquadConsultantChatPage />} />
                <Route path="/squads/:squadId/:tab?" element={<SquadDetailPage />} />
                {/* The retired Action Center page: pending actions are the Feed's Needs you. */}
                <Route path="/actions" element={<ActionsRedirect />} />
                <Route path="/actions/:actionId" element={<ActionsRedirect />} />
                <Route path="/work-streams/:workStreamId/review" element={<WorkflowReviewRoute />} />
                <Route path="/inbox" element={<InboxPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/onboarding" element={<OnboardingPage />} />
                <Route path="/schedules" element={<SchedulesPage />} />
                <Route path="/recommendations" element={<Navigate to="/settings?section=ops-insights" replace />} />
                <Route path="/voice" element={<VoiceWorkspacePage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
              <DesktopFooter />
            </main>
          </div>

          <MobileBottomNav />

          {/* Inbox popup - triggered from header (desktop) */}
          <InboxPopup />

          {/* ?review=<work stream> opens a workflow gate's review over any page (notifications, links) */}
          <WorkflowReviewDeepLink />

          {/* Drop or paste a screenshot anywhere to have the Assistant file it */}
          <ScreenshotFiling />

          {/* The Assistant, over every page */}
          <ChatDrawer />
        </div>
      </FloatingWindowsProvider>
    </InboxPopupProvider>
  )
}
