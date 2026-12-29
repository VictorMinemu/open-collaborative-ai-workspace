import { PRODUCT_NAME } from "@ocw/contracts";
import type { MetadataRoute } from "next";

/** A standalone Home Screen app can opt into approval push on iOS. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: PRODUCT_NAME,
    short_name: PRODUCT_NAME,
    start_url: "/",
    display: "standalone",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
