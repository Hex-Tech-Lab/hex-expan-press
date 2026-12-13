import Link from "next/link";
import type { CreatorProductRef } from "../../src/lib/creator-product";

/**
 * Fail-closed product picker (audit C-01). Rendered when a creator has several books and the
 * surface has no valid `product` selector, so nothing is bound until the creator chooses one.
 * Links carry the product id, which is unambiguous even if two books share a slug.
 */
export default function ProductPicker({
  title,
  body,
  basePath,
  products,
}: {
  title: string;
  body: string;
  basePath: string;
  products: CreatorProductRef[];
}) {
  return (
    <div className="mx-auto max-w-[680px] px-5 py-12" role="region" aria-label="Choose a book">
      <h1 className="font-sans text-[length:var(--text-heading-1-size)] font-bold text-[#2B2520]">{title}</h1>
      <p className="mt-2 text-[length:var(--font-size-base)] text-[#6E5F53]">{body}</p>
      <ul className="mt-5 space-y-3">
        {products.map((p) => (
          <li key={p.id}>
            <Link
              href={`${basePath}?product=${encodeURIComponent(p.id)}`}
              className="block rounded-xl border border-[#EADFD1] bg-[#FFFDF9] p-4 font-semibold text-[#2B2520] no-underline hover:bg-[#F3ECDF]"
            >
              {p.title}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
