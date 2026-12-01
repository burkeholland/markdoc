import { redirect } from "next/navigation";
import { cache } from "react";
import { cookies } from "next/headers";
import type { Metadata } from "next";
import { auth, githubConfigured } from "@/auth";
import { Landing } from "@/components/landing/landing";
import { Dashboard } from "@/components/dashboard/dashboard";
import { getGitHubToken, listDocumentsForUser } from "@/server/documents";
import { DEFAULT_DASHBOARD_SORT, SORT_COOKIE, isDashboardSort } from "@/lib/dashboard-sort";
import { embeddedDocumentPath } from "@/server/http";
import { publicOrigin } from "@/server/public-origin";

export const dynamic = "force-dynamic";

const title = "Markdoc — Collaborative Markdown Editor for Teams and AI Agents";
const description = "Edit Markdown and a live preview together, review changes in real time, and publish to GitHub. Free while in preview.";
const image = { url: "/brand/og.png", width: 1200, height: 630, alt: "Markdoc — Markdown, together." };

const homeSession = cache(() => auth());

export async function generateMetadata(): Promise<Metadata> {
  const session = await homeSession();
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: "/" },
    robots: { index: !session?.user?.id, follow: !session?.user?.id },
    openGraph: { type: "website", title, description, siteName: "Markdoc", url: "/", images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function HomePage() {
  const session = await homeSession();
  const embedPath = await embeddedDocumentPath(session?.user?.id);
  if (embedPath) redirect(embedPath);
  if (session?.user?.id) {
    const user = { id: session.user.id, login: session.user.login ?? null, name: session.user.name ?? null, image: session.user.image ?? null };
    const [docs, token, cookieStore] = await Promise.all([listDocumentsForUser(user), getGitHubToken(user.id), cookies()]);
    // The saved sort travels in a cookie so the server renders the cards in that order (#165).
    const savedSort = cookieStore.get(SORT_COOKIE)?.value;
    return (
      <Dashboard
        user={{ id: user.id, name: user.name ?? user.login ?? "You", login: user.login, image: user.image }}
        documents={docs.map((d) => ({ ...d, updatedAt: d.updatedAt.toISOString(), createdAt: d.createdAt.toISOString(), lastOpenedAt: d.lastOpenedAt?.toISOString() ?? null, deletedAt: null }))}
        githubAvailable={!!token}
        githubConfigured={githubConfigured}
        initialSort={isDashboardSort(savedSort) ? savedSort : DEFAULT_DASHBOARD_SORT}
      />
    );
  }
  const url = `${publicOrigin()}/`;
  const structuredData = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", "@id": `${url}#website`, url, name: "Markdoc", description },
      {
        "@type": "SoftwareApplication",
        "@id": `${url}#application`,
        url,
        name: "Markdoc",
        description,
        applicationCategory: "DeveloperApplication",
        browserRequirements: "Requires a web browser",
        offers: { "@type": "Offer", price: 0, priceCurrency: "USD", description: "Free while in preview." },
        sameAs: ["https://github.com/burkeholland/markdoc", "https://www.producthunt.com/products/markdoc-3"],
      },
    ],
  };
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, "\\u003c") }} />
      <Landing />
    </>
  );
}
