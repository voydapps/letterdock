import { Banner } from '../../components/ui';
import { useNotices } from '../../store/notices';

export function Notices() {
  const items = useNotices((s) => s.items);
  const close = useNotices((s) => s.close);
  return (
    <>
      {items.map((n) => (
        <Banner key={n.id} tone="warning" role="status" onDismiss={() => close(n.id)}>
          {n.message}
        </Banner>
      ))}
    </>
  );
}
