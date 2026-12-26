/** The blue bar of every page of the site. */
export function TitleBar({ title, links }: { title: string; links: readonly (readonly [string, string])[] }) {
  return (
    <header class="titlebar">
      <span>{title}</span>
      <nav aria-label="Site">
        {links.map(([label, target]) => (
          <a key={target} href={target}>
            {label}
          </a>
        ))}
      </nav>
    </header>
  );
}
