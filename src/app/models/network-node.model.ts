export type NetworkCluster =
  | 'all'
  | 'core'
  | 'creative'
  | 'simulation'
  | 'enterprise';

export type DeploymentTier = 'cloud_run' | 'ai_studio' | 'android_build' | 'draft';

export type NodeAccount = 'work' | 'personal';

export interface NetworkNode {
  id: string;
  name: string;
  account: NodeAccount;
  accountEmail: string;
  cluster: Exclude<NetworkCluster, 'all'>;
  status: 'deployed' | 'draft';
  tier: DeploymentTier;
  url?: string;
  createdDate: string;
  updatedAt: string;
  description: string;
  tags: string[];
  iconType?: 'core' | 'music' | 'code' | 'city' | 'game' | 'shield' | 'doc' | 'bot' | '3d' | 'palette' | 'router';
}

export interface ClusterInfo {
  id: NetworkCluster;
  label: string;
  description: string;
  iconName: string;
}
