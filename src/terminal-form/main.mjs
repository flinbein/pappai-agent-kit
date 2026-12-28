// Shows the form of a terminal method on the terminal of its call.
import { openScreen } from '@flinbein/pappai-tui/screen';

const PAUSE = 'printf "\\nThe program ended with status %s. Press Enter to return to the sessions. " "$1"; read -r _';

/** @returns {Promise<number>} the exit status of the call */
export async function showForm(form, api, {signal, gone}) {
  const end = AbortSignal.any([signal, gone]), screen = await openScreen();
  let outside = false;
  const leave = () => { if (!outside) screen.close(); };
  end.addEventListener('abort', leave, {once: true});
  if (end.aborted) leave();
  const run = async ({command, args, ended}) => {
    const stop = AbortSignal.any([ended, end]);
    outside = true;
    try {
      const code = await screen.runOutside(command, args, {signal: stop});
      // Its last words would go away with the plain terminal.
      if (code && code !== 130 && !stop.aborted) await screen.runOutside('/bin/sh', ['-c', PAUSE, 'sh', String(code)], {signal: end});
    } finally { outside = false; if (end.aborted) leave(); }
  };
  try {
    const { openForm } = await import('./app.mjs');
    if (!end.aborted) openForm(screen.renderer, {form, api, run, onExit: screen.close});
    await screen.closed;
  } finally { screen.close(); }
  if (signal.aborted) return 130;
  // The next request tells the reason with its code.
  if (gone.aborted) await api.list({});
  return 0;
}
