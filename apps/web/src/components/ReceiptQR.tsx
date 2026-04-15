import { QRCodeSVG } from "qrcode.react";

type Props = { url: string; size?: number };

export function ReceiptQR({ url, size = 180 }: Props) {
  return (
    <div className="receipt-qr">
      <QRCodeSVG value={url} size={size} level="M" includeMargin />
      <p className="receipt-qr-caption">Scan to open this receipt</p>
    </div>
  );
}
