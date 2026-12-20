export interface MaintenanceModeStatus {
  enabled: boolean;
  message: string | null;
  changedAt: string | null;
  changedBy: string | null;
}

export interface MaintenanceModeOptions {
  enabled?: boolean;
  message?: string | null;
}

export class MaintenanceModeService {
  private status: MaintenanceModeStatus;

  constructor(options: MaintenanceModeOptions = {}) {
    this.status = {
      enabled: options.enabled ?? false,
      message: options.enabled ? options.message?.trim() || null : null,
      changedAt: options.enabled ? new Date().toISOString() : null,
      changedBy: options.enabled ? "configuration" : null,
    };
  }

  getStatus(): MaintenanceModeStatus {
    return { ...this.status };
  }

  isEnabled(): boolean {
    return this.status.enabled;
  }

  setEnabled(enabled: boolean, message: string | null, changedBy: string): MaintenanceModeStatus {
    this.status = {
      enabled,
      message: enabled ? message : null,
      changedAt: new Date().toISOString(),
      changedBy,
    };
    return this.getStatus();
  }
}
