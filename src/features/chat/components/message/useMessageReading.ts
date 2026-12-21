import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { speak, stop } from '@/utils/tts';

// Speech is shared across chat rows. A browser may never fire onend after cancel().
let stopActive: (() => Promise<void>) | undefined;

export function useMessageReading(getText: (() => string) | undefined, variantId?: string) {
  const { t } = useTranslation('chatV2');
  const [reading, setReading] = useState(false);
  const stopThis = useRef<() => Promise<void>>();

  // The callback identifies the store, message and ordered set of displayed blocks.
  useEffect(() => () => {
    void stopThis.current?.();
  }, [getText, variantId]);

  const toggleReading = useCallback(async () => {
    if (stopThis.current) return stopThis.current();
    const text = getText?.();
    if (!text) return;

    const previous = stopActive?.();
    const finish = () => {
      if (stopThis.current !== cancel) return;
      stopThis.current = undefined;
      stopActive = undefined;
      setReading(false);
    };
    const cancel = async () => {
      finish();
      try {
        await stop();
      } catch (error) {
        showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.stopReading'));
      }
    };
    stopThis.current = stopActive = cancel;
    setReading(true);
    try {
      if (previous) await previous;
      if (stopThis.current === cancel) await speak(text);
    } catch (error) {
      if (stopThis.current === cancel) {
        showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.readAloud'));
      }
    } finally {
      finish();
    }
  }, [getText, t]);

  return { reading, toggleReading };
}
