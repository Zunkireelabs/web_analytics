// The small progress ring used by the AI usage card and its settings panel.
export default function Ring({ percent, color, text, size = 32 }) {
  const inner = size - 7;
  return (
    <span className="grid place-items-center rounded-full shrink-0" style={{ width: size, height: size, background: `conic-gradient(${color} ${percent}%, #ebeae8 0)` }}>
      <span className="grid place-items-center rounded-full bg-white text-[10px] font-semibold tnum" style={{ width: inner, height: inner }}>{text}</span>
    </span>
  );
}
