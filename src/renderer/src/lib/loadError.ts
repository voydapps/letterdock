// The line in the main window when its first load failed.
import { STILL_PREPARING, type AppError } from '../../../shared/errors';

/** `retry`: false when the window loads by itself as soon as the engine is ready ('engine:restarted'). */
export function loadErrorNotice(e: AppError): { tone: 'info' | 'danger'; text: string; retry: boolean } {
  return e.details === STILL_PREPARING
    ? { tone: 'info', text: 'Letterdock is preparing your mail after the update. This can take a few minutes.', retry: false }
    : { tone: 'danger', text: `Letterdock can't read its data. ${e.message}`, retry: true };
}
