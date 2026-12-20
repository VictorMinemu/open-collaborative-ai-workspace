import type { Metadata } from "next";
import { Suspense } from "react";
import { SearchPageView } from "@/components/search/search-results";

export const metadata: Metadata = {
  title: "Search",
  description: "Messages, cards, files and memory you can open",
};

export default function SearchPage() {
  return (
    <Suspense>
      <SearchPageView />
    </Suspense>
  );
}
