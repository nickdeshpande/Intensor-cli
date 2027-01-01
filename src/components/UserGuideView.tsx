import { UserGuide } from './UserGuide.tsx';

export function UserGuideView({
  onOpenVault,
  onOpenSettings,
}: {
  onOpenVault: () => void;
  onOpenSettings?: (tab?: 'general' | 'providers' | 'connectors') => void;
}) {
  return <UserGuide onOpenVault={onOpenVault} onOpenSettings={onOpenSettings} />;
}
