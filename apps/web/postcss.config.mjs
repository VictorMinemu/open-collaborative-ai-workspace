import { textScale } from "./scripts/postcss-text-scale.mjs";

export default {
  plugins: ["@tailwindcss/postcss", textScale()],
};
