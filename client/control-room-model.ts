// Opens the Control Room page: in Paseo's browser inside the harness repo's workspace (desktop app),
// else in the system browser.
export type OpenControlRoomInput = {
  url: string;
  workspaceId: string | null;
  openBrowser: ((input: { url: string; workspaceId: string }) => void) | undefined;
  openExternal: (url: string) => Promise<void>;
};

export async function openControlRoom({ url, workspaceId, openBrowser, openExternal }: OpenControlRoomInput): Promise<void> {
  if (openBrowser && workspaceId) {
    openBrowser({ url, workspaceId });
    return;
  }
  await openExternal(url);
}

// The screen opens the page itself the first time the URL is known; later badge polls must not reopen it.
export function onceOpener(open: (url: string) => void): (url: string | null) => void {
  let done = false;
  return (url) => {
    if (done || !url) return;
    done = true;
    open(url);
  };
}

// The harness repo (and so its workspace) is only known once settings have loaded; handing the URL to the
// opener earlier would open it in the system browser even when Paseo's browser is available.
export function urlWhenReady(url: string | null, settingsLoading: boolean): string | null {
  return settingsLoading ? null : url;
}
