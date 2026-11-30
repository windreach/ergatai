/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "#0b0b0f",
        surface: "#14141c",
        surface2: "#1a1a24",
        border: "#26262d",
        muted: "#8a8a93",
        accent: "#6366f1",
      },
    },
  },
  plugins: [],
}
