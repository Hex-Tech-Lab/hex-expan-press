import { GLOBAL } from "../../../payments/src/settings_registry";
import { BrandFooter, BrandFrame, BrandWordmark } from "../../src/components/brand/brand";
import type { BookChoice } from "../../src/lib/creator-product";

/** Shown to a creator with several books until one is chosen, so that nothing is read or signed for the wrong book. */
export default function BookPicker({ path, books }: { path: string; books: BookChoice[] }) {
  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/creator/dashboard" label="Creator dashboard" />
      </header>
      <main className="mx-auto w-full max-w-[680px] glass-card card-shadow rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8">
        <h1 className="text-2xl font-bold text-gray-900">Choose a book</h1>
        <p className="mt-2 text-base text-gray-700">Each book has its own review, consents and agreement.</p>
        <ul className="mt-5 space-y-3">
          {books.map((book) => (
            <li key={book.id}>
              <a
                href={`${path}?product=${encodeURIComponent(book.id)}`}
                className="block min-h-11 rounded-2xl border border-[#dcc7b4] bg-[#fff2e4]/60 p-4 font-semibold text-gray-900 break-words hover:bg-[#fff2e4]"
              >
                {book.title.trim() || "Untitled book"}
                <span className="block text-sm font-normal text-gray-600">{book.slug}</span>
              </a>
            </li>
          ))}
        </ul>
      </main>
      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">Privacy Policy</a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">Terms of Service</a>
        <span>{GLOBAL.email.support}</span>
      </BrandFooter>
    </BrandFrame>
  );
}
