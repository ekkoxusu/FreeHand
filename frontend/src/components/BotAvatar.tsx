import { useEffect, useState } from "react";

interface BotLike {
  id: string;
  name?: string;
  avatar_url?: string | null;
}

function hueOf(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) % 360;
  return hash;
}

export function BotAvatar({ bot, size = 28 }: { bot: BotLike; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [bot.avatar_url]);
  const label = bot.name || bot.id;
  const dims = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.42)) };
  if (bot.avatar_url && !failed) {
    return (
      <img
        className="bot-avatar"
        src={bot.avatar_url}
        alt={label}
        aria-label={label}
        title={label}
        style={dims}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span
      className="bot-avatar bot-avatar-fallback"
      style={{ ...dims, background: `hsl(${hueOf(bot.id)} 45% 42%)` }}
      role="img"
      aria-label={label}
      title={label}
    >
      {label.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}
