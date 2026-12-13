import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/**
 * A QR code for a UPI link, rendered as a data-URL image.
 *
 * On a desktop a `upi://` link does nothing — no app is registered for the
 * scheme — so the way to pay from a laptop is to scan the same link with the
 * phone that has the UPI app on it. The QR encodes exactly the string the
 * mobile button would open, so both paths are identical.
 *
 * Generation is async and entirely offline: `qrcode` draws locally with no
 * network call, which matters because settling up often happens at a
 * restaurant table with no signal.
 */

interface QrState {
  /** Which link this result belongs to, so a stale result is recognisable. */
  readonly link: string;
  readonly dataUrl: string | null;
  readonly failed: boolean;
}

export function UpiQrCode({ link, size = 192 }: { readonly link: string; readonly size?: number }) {
  const [state, setState] = useState<QrState>({ link: '', dataUrl: null, failed: false });

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(link, {
      width: size,
      margin: 1,
      errorCorrectionLevel: 'M',
      // Pure black on white: scanners cope badly with themed colours, and this
      // image is read by a phone camera, not by the page's palette.
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((dataUrl) => {
        if (active) {
          setState({ link, dataUrl, failed: false });
        }
      })
      .catch(() => {
        if (active) {
          setState({ link, dataUrl: null, failed: true });
        }
      });

    return () => {
      active = false;
    };
  }, [link, size]);

  // Comparing the link rather than resetting state in the effect body keeps
  // this to one render per result instead of a cascade.
  const current = state.link === link ? state : null;

  return (
    <div
      className="grid place-items-center rounded-xl bg-white p-3"
      style={{ width: size + 24, height: size + 24 }}
    >
      {current === null ? (
        <span className="text-xs text-neutral-500">Generating…</span>
      ) : current.failed || current.dataUrl === null ? (
        <span role="alert" className="px-2 text-center text-xs text-red-700">
          Could not generate the QR code.
        </span>
      ) : (
        <img
          src={current.dataUrl}
          width={size}
          height={size}
          alt="QR code containing the UPI payment link. Scan it with any UPI app."
        />
      )}
    </div>
  );
}
