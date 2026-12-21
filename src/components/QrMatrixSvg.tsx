import React, { useMemo } from 'react';
import QRCode from 'qrcode';

interface QrMatrixSvgProps {
  value: string;
  size?: number;
  quietZoneModules?: number;
  darkColor?: string;
  lightColor?: string;
  className?: string;
  ariaLabel?: string;
}

/**
 * Pure vector SVG QR renderer using QRCode.create() math only.
 * Works reliably on Chrome, Edge, Firefox, Safari, Android, and iOS even when
 * HTML5 Canvas / toDataURL is blocked by privacy extensions or resistFingerprinting.
 */
export const QrMatrixSvg: React.FC<QrMatrixSvgProps> = ({
  value,
  size = 240,
  quietZoneModules = 3,
  darkColor = '#0B141A',
  lightColor = '#FFFFFF',
  className = '',
  ariaLabel = 'Device linking QR code',
}) => {
  const matrix = useMemo(() => {
    if (!value) return null;
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const count = qr.modules.size;
      const rects: Array<{ x: number; y: number; w: number }> = [];

      // Merge horizontal dark runs into single <rect> elements for fast, crisp rendering
      for (let r = 0; r < count; r++) {
        let c = 0;
        while (c < count) {
          if (!qr.modules.get(r, c)) {
            c += 1;
            continue;
          }
          const start = c;
          while (c < count && qr.modules.get(r, c)) {
            c += 1;
          }
          rects.push({ x: start + quietZoneModules, y: r + quietZoneModules, w: c - start });
        }
      }

      return {
        viewSize: count + quietZoneModules * 2,
        rects,
      };
    } catch {
      return null;
    }
  }, [value, quietZoneModules]);

  if (!matrix) {
    return null;
  }

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      width={size}
      height={size}
      viewBox={`0 0 ${matrix.viewSize} ${matrix.viewSize}`}
      shapeRendering="crispEdges"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
    >
      <rect width={matrix.viewSize} height={matrix.viewSize} fill={lightColor} />
      {matrix.rects.map((rect, idx) => (
        <rect
          key={`${rect.y}-${rect.x}-${idx}`}
          x={rect.x}
          y={rect.y}
          width={rect.w}
          height={1}
          fill={darkColor}
        />
      ))}
    </svg>
  );
};
