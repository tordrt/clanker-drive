export function Logo({ inset = true }: { inset?: boolean }) {
  return (
    <span className={`flex items-center gap-2.5 ${inset ? "px-2.5" : ""} font-semibold text-[15px] tracking-tight`}>
      <span className="w-[22px] h-[22px] rounded-md bg-fg" aria-hidden="true" />
      Clanker Drive
    </span>
  );
}
