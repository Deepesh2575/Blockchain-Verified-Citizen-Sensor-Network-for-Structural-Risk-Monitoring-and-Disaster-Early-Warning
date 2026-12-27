import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const inter = Inter({
  variable: "--font-sans",
  subsets: ["latin"],
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-mono",
  subsets: ["latin"],
});

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Authority Dashboard | SIH 2026",
  description: "Blockchain-Verified Citizen Sensor Network Command Center",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const runtimeConfig = {
    gatewayUrl:
      process.env.GATEWAY_PUBLIC_URL?.trim() ||
      process.env.NEXT_PUBLIC_GATEWAY_URL?.trim() ||
      "",
    gatewayToken:
      process.env.GATEWAY_READ_TOKEN?.trim() ||
      process.env.NEXT_PUBLIC_GATEWAY_TOKEN?.trim() ||
      "",
  };
  const serializedRuntimeConfig = JSON.stringify(runtimeConfig).replace(/</g, "\\u003c");

  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable} h-full antialiased dark`}
    >
      <body className="min-h-full flex flex-col bg-neutral-950 text-white selection:bg-orange-500/30 font-sans">
        <script
          dangerouslySetInnerHTML={{
            __html: `window.__CSN_RUNTIME_CONFIG__=${serializedRuntimeConfig};`,
          }}
        />
        {children}
      </body>
    </html>
  );
}
