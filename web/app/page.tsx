import type { Metadata } from "next";
import { GLOBAL } from "../../payments/src/settings_registry";
import LandingPage from "../src/components/landing/landing-page";
import { pageAddress } from "../src/lib/page-address";
import MaxMotionProvider from "../src/components/motion/max-motion-provider";

const address = pageAddress("/");

export const metadata: Metadata = {
  title: "ExpanPress · Your Voice Deserves to Be a Book",
  description:
    "A private publishing house for elite creators. We study your life's work, craft your digital book, and publish it for you. You review the book, confirm that it is accurate, and approve it for release.",
  alternates: { canonical: address },
  openGraph: {
    type: "website",
    siteName: "ExpanPress",
    title: "ExpanPress · Your Voice Deserves to Be a Book",
    description:
      "We study your life's work, craft your digital book, and handle everything from publishing to payouts. You review the book, confirm that it is accurate, and approve it for release.",
    url: address,
  },
  twitter: { card: "summary_large_image" },
};

export default function Home() {
  // Launch state, baked at build time from env. "Creators are joining" is shown only when NEXT_PUBLIC_ONBOARDING_ACTIVE is "true";
  // set it after the first creator has signed, never before. Otherwise the bar says "COMING SOON".
  const onboarding = process.env.NEXT_PUBLIC_ONBOARDING_ACTIVE === "true";
  // domMax: the landing page uses layout animations (card expand); JourneyDots renders m.*.
  return (
    <MaxMotionProvider>
      <LandingPage
        onboarding={onboarding}
        supportEmail={GLOBAL.email.support}
        browseBooks={
          GLOBAL.storefront.browse_books_enabled
            ? { label: GLOBAL.storefront.browse_books_label, path: GLOBAL.storefront.browse_books_path }
            : null
        }
      />
    </MaxMotionProvider>
  );
}
