import { Suspense, lazy } from 'react';
import { useCleanup } from '../../store/cleanup';

const CleanupDialogs = lazy(() => import('./CleanupDialogs'));

export function CleanupHost() {
  const req = useCleanup((s) => s.dialog);
  if (!req) return null;
  return (
    <Suspense fallback={null}>
      <CleanupDialogs req={req} />
    </Suspense>
  );
}
