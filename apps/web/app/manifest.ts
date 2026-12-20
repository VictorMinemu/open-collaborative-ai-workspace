import type { MetadataRoute } from "next";

/** A standalone Home Screen app can opt into approval push on iOS. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Open Collaborative AI Workspace",
    short_name: "OCW",
    start_url: "/",
    display: "standalone",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
