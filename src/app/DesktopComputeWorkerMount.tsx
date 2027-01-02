import {
  useDesktopComputeWorker,
  type UseDesktopComputeWorkerOptions,
} from '../hooks/useDesktopComputeWorker';

export function DesktopComputeWorkerMount(props: UseDesktopComputeWorkerOptions) {
  useDesktopComputeWorker(props);
  return null;
}
