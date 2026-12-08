import { Link } from '@tanstack/react-router';

const ITEMS = [
  { to: '/inspection', label: '概览', exact: true },
  { to: '/inspection/findings', label: '发现', exact: false },
  { to: '/inspection/binaries', label: '二进制', exact: false },
  { to: '/inspection/knowledge-base', label: '知识库', exact: false },
  { to: '/inspection/sensors', label: '传感器', exact: false },
] as const;

/** Section switcher shared by the 巡查 pages. */
export function InspectionNav() {
  return (
    <nav aria-label="巡查" className="flex w-full flex-nowrap gap-1 overflow-x-auto rounded-md bg-muted p-1">
      {ITEMS.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          activeOptions={{ exact: item.exact }}
          className="whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
          activeProps={{ className: 'bg-background text-foreground shadow-xs', 'aria-current': 'page' }}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
