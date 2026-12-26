import type { Metadata } from "next";
import { GLOBAL } from "../../payments/src/settings_registry";
import LandingPage from "../src/components/landing/landing-page";
import { pageAddress } from "../src/lib/page-address";
import MaxMotionProvider from "../src/components/motion/max-motion-provider";

const address = pageAddress("/");

export const metadata: Metadata = {
  title: "ExpanPress · Your Voice Deserves to Be a Book",
  description:
    "A private publishing house for elite creators. We study your life's work, craft your digital book, and publish it for you. You review and approve every page.",
  alternates: { canonical: address },
  openGraph: {
    type: "website",
    siteName: "ExpanPress",
    title: "ExpanPress · Your Voice Deserves to Be a Book",
    description:
      "We study your life's work, craft your digital book, and handle everything from publishing to payouts. You review and approve every page.",
    url: address,
  },
  twitter: { card: "summary_large_image" },
};

export default function Home() {
  // Launch state: baked at build time from env (defaults to onboarding while
  // C3 is unsigned). Flip NEXT_PUBLIC_ONBOARDING_ACTIVE=false to retire the
  // onboarding claim — the spotlight bar copy follows automatically.
  const onboarding = process.env.NEXT_PUBLIC_ONBOARDING_ACTIVE !== "false";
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
