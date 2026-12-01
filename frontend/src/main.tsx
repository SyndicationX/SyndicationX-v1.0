import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { installExclusiveBrowserSessionGuard } from './common/auth/exclusiveBrowserSession'
import { installPortalFetchInterceptor } from './common/auth/portalFetch'
import { installPortalLogoutTabSync } from './common/auth/portalLogoutBroadcast'
import { hydratePortalSessionFromMirror, installPortalSessionTabHandoff } from './common/auth/sessionTabHandoff'
import { initPortalThemeOnDocument } from './common/theme/portalTheme'
import './index.css'
import App from './App.tsx'
import ToastHost from './common/components/Toast/ToastHost'

initPortalThemeOnDocument()
installPortalLogoutTabSync()
hydratePortalSessionFromMirror()
installPortalFetchInterceptor()
installExclusiveBrowserSessionGuard()
installPortalSessionTabHandoff()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <>
      <App />
      <ToastHost />
    </>
  </StrictMode>,
)
