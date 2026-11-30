import { useState } from "react"
import { isPaired } from "./lib/api"
import { Pair } from "./pages/Pair"
import { Chat } from "./pages/Chat"

export default function App() {
  const [paired, setPaired] = useState(isPaired())
  if (!paired) return <Pair onPaired={() => setPaired(true)} />
  return <Chat />
}
