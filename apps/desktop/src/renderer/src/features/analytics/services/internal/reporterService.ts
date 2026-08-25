import type { TuttidClient, TrackEvent } from "@tutti-os/client-tuttid-ts";
import type {
  IReporterService,
  ReporterEventInput,
  ReporterEventParams
} from "../reporterService.interface";

export interface ReporterServiceDependencies {
  enabled?: boolean;
  tuttidClient: Pick<TuttidClient, "trackEvents">;
  now?: () => number;
}

export class ReporterService implements IReporterService {
  readonly _serviceBrand: undefined;

  private readonly tuttidClient: Pick<TuttidClient, "trackEvents">;
  private readonly now: () => number;
  private readonly enabled: boolean;

  constructor(dependencies: ReporterServiceDependencies) {
    this.tuttidClient = dependencies.tuttidClient;
    this.now = dependencies.now ?? Date.now;
    this.enabled = dependencies.enabled !== false;
  }

  async track(name: string, params?: ReporterEventParams): Promise<void> {
    await this.trackEvents([{ name, params }]);
  }

  async trackEvents(events: ReporterEventInput[]): Promise<void> {
    if (!this.enabled || events.length === 0) {
      return;
    }

    try {
      const tuttidEvents = events.map((event) => this.toTuttidEvent(event));
      await this.tuttidClient.trackEvents(tuttidEvents);
    } catch {
      // Analytics is best-effort in the renderer and must not affect product flows.
    }
  }

  private toTuttidEvent(event: ReporterEventInput): TrackEvent {
    const tuttidEvent: TrackEvent = {
      client_ts: event.clientTS ?? this.now(),
      name: event.name
    };
    if (event.params) {
      tuttidEvent.params = { ...event.params };
    }
    return tuttidEvent;
  }
}
