import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Alert, AlertDocument } from './schemas/alert.schema';
import { TelemetryEvent, TelemetryEventDocument } from '../ingestion/schemas/telemetry-event.schema';
import { VehiclesService } from '../vehicles/vehicles.service';

// Thresholds and limits from the low-battery request (see SUBMISSION.md,
// Task 5, for the assumptions behind each one).
export const BATTERY_WARNING_BELOW = 30; // early warning: time to reroute / send backup
export const BATTERY_CRITICAL_BELOW = 15; // act now
export const STANDARD_COOLDOWN_MS = 24 * 60 * 60 * 1000; // max one alert per severity per day
export const PRIORITY_MIN_DROP = 1; // priority vehicles re-alert on every further 1-point drop

export const LOW_BATTERY = 'low-battery';
type Severity = 'warning' | 'critical';
const RANK: Record<Severity, number> = { warning: 1, critical: 2 };

export type BatteryCheckResult =
  | { action: 'none'; reason: string }
  | { action: 'resolved'; count: number }
  | { action: 'suppressed'; reason: string }
  | { action: 'alerted'; alert: unknown };

@Injectable()
export class BatteryAlertService {
  private readonly logger = new Logger(BatteryAlertService.name);

  constructor(
    @InjectModel(Alert.name) private alertModel: Model<AlertDocument>,
    @InjectModel(TelemetryEvent.name) private telemetryModel: Model<TelemetryEventDocument>,
    private readonly vehiclesService: VehiclesService,
  ) {}

  /**
   * Called for each newly ingested reading that carries a numeric battery level.
   * Event-driven on purpose: it never scans historical data, so shipping this
   * doesn't fire an alert for every vehicle already sitting below 30%.
   */
  async checkReading(reading: {
    _id?: unknown;
    vehicleId: string;
    recordedAt: Date;
    batteryLevel: number;
  }): Promise<BatteryCheckResult> {
    const { vehicleId, recordedAt, batteryLevel } = reading;

    // Late/out-of-order delivery: a newer reading already describes the
    // battery's current state, so this one is history, not news.
    const newer = await this.telemetryModel
      .findOne({ vehicleId, recordedAt: { $gt: recordedAt }, _id: { $ne: reading._id } })
      .select({ _id: 1 })
      .exec();
    if (newer) {
      return { action: 'none', reason: 'stale reading: a newer one already exists' };
    }

    if (batteryLevel >= BATTERY_WARNING_BELOW) {
      // Recovered (charged / replaced): close the low-battery episode so the
      // dispatch "active alerts" list stays truthful.
      const res = await this.alertModel
        .updateMany({ vehicleId, type: LOW_BATTERY, resolvedAt: null }, { resolvedAt: new Date() })
        .exec();
      return res.modifiedCount > 0
        ? { action: 'resolved', count: res.modifiedCount }
        : { action: 'none', reason: 'battery ok' };
    }

    const severity: Severity = batteryLevel < BATTERY_CRITICAL_BELOW ? 'critical' : 'warning';
    const vehicle = await this.vehiclesService.findByVehicleId(vehicleId);
    // Unknown vehicles (ingestion doesn't check the registry) are treated as standard.
    const priority = !!vehicle?.priority;

    const suppressReason = priority
      ? await this.priorityShouldSuppress(vehicleId, severity, batteryLevel)
      : await this.standardShouldSuppress(vehicleId, severity);
    if (suppressReason) {
      return { action: 'suppressed', reason: suppressReason };
    }

    const label = severity === 'critical' ? 'CRITICAL' : 'Warning';
    const alert = await this.alertModel.create({
      vehicleId,
      type: LOW_BATTERY,
      severity,
      batteryLevel,
      message:
        `${label}: vehicle ${vehicleId} battery at ${batteryLevel}%` +
        ` (below ${severity === 'critical' ? BATTERY_CRITICAL_BELOW : BATTERY_WARNING_BELOW}%)` +
        (priority ? ' [priority vehicle]' : ''),
    });
    this.logger.log(`Low-battery ${severity} alert for ${vehicleId} at ${batteryLevel}%`);
    return { action: 'alerted', alert };
  }

  /** Standard vehicles: at most one alert per severity per 24h; escalation always gets through. */
  private async standardShouldSuppress(vehicleId: string, severity: Severity): Promise<string | null> {
    const sameOrWorse = Object.keys(RANK).filter((s) => RANK[s as Severity] >= RANK[severity]);
    const recent = await this.alertModel
      .findOne({
        vehicleId,
        type: LOW_BATTERY,
        severity: { $in: sameOrWorse },
        createdAt: { $gte: new Date(Date.now() - STANDARD_COOLDOWN_MS) },
      })
      .exec();
    return recent ? `already alerted ${recent.severity} in the last 24h` : null;
  }

  /**
   * Priority vehicles: no daily cap. Alert on first low reading, on escalation,
   * and every time it drops a further PRIORITY_MIN_DROP points. A repeat of the
   * same value (duplicates, a parked vehicle) doesn't re-alert.
   */
  private async priorityShouldSuppress(
    vehicleId: string,
    severity: Severity,
    batteryLevel: number,
  ): Promise<string | null> {
    const last = await this.alertModel
      .findOne({ vehicleId, type: LOW_BATTERY, resolvedAt: null })
      .sort({ createdAt: -1 })
      .exec();
    if (!last || last.batteryLevel === undefined) return null;
    if (RANK[severity] > RANK[(last.severity as Severity) ?? 'warning']) return null;
    if (batteryLevel <= last.batteryLevel - PRIORITY_MIN_DROP) return null;
    return `priority: less than ${PRIORITY_MIN_DROP} point drop since last alert at ${last.batteryLevel}%`;
  }
}
