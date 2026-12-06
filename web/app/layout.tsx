import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Parachute · Liquidation cover",
  description: "Buy cover that pays out if your perp position gets liquidated. Built on Solana.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
