declare function isAdmin(): boolean;

declare function getTavernHelperExtensionId(): string;

declare function getExtensionType(extension_id: string): 'local' | 'global' | 'system' | null;

type ExtensionInstallationInfo = {
  current_branch_name: string;
  current_commit_hash: string;
  is_up_to_date: boolean;
  remote_url: string;
};

declare function getExtensionInstallationInfo(extension_id: string): Promise<ExtensionInstallationInfo | null>;

declare function isInstalledExtension(extension_id: string): boolean;

declare function installExtension(url: string, type: 'local' | 'global'): Promise<Response>;

declare function uninstallExtension(extension_id: string): Promise<Response>;

declare function reinstallExtension(extension_id: string): Promise<Response>;

declare function updateExtension(extension_id: string): Promise<Response>;
