import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model } from 'mongoose';
import { Alert, AlertDocument } from './schemas/alert.schema';
import { TelemetryEvent, TelemetryEventDocument } from '../ingestion/schemas/telemetry-event.schema';

const OFFLINE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes

@Injectable()
export class AlertingService {
  private readonly logger = new Logger(AlertingService.name);
  private sweepInProgress = false;

  constructor(
    @InjectModel(Alert.name) private alertModel: Model<AlertDocument>,
    // Reaching directly into ingestion's collection here rather than going
    // through IngestionService/VehiclesService - convenient short-term, but
    // means this module now knows about telemetry's schema shape directly.
    @InjectModel(TelemetryEvent.name) private telemetryModel: Model<TelemetryEventDocument>,
  ) {}

  async checkVehicleOffline(vehicleId: string, lastSeenAt: Date) {
    const staleFor = Date.now() - lastSeenAt.getTime();
    if (staleFor <= OFFLINE_THRESHOLD_MS) {
      return null;
    }

    // One alert per outage. An outage is identified by lastSeenAt: any offline
    // alert created after the vehicle's last reading was raised for this same
    // outage (the vehicle hasn't reported since), so the sweep must not raise
    // another one - whether or not ops have resolved it.
    //
    // Once the vehicle reports again, lastSeenAt moves past that alert, so the
    // next time it goes silent is a new outage and alerts again. This replaces
    // the old 6h time-window debounce, which also swallowed genuine repeat
    // outages (VANTRA-441).
    const alertForThisOutage = await this.alertModel
      .findOne({
        vehicleId,
        type: 'vehicle-offline',
        createdAt: { $gte: lastSeenAt },
      })
      .exec();

    if (alertForThisOutage) {
      return null;
    }

    return this.alertModel.create({
      vehicleId,
      type: 'vehicle-offline',
      message: `Vehicle ${vehicleId} has not reported telemetry in over 15 minutes`,
    });
  }

  findActiveForVehicle(vehicleId: string) {
    return this.alertModel.find({ vehicleId, resolvedAt: null }).exec();
  }

  resolve(alertId: string) {
    return this.alertModel.findByIdAndUpdate(alertId, { resolvedAt: new Date() }).exec();
  }

  /**
   * Sweeps every vehicle's most recent telemetry event and raises offline
   * alerts as needed. Called on a schedule.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweepFleetForOffline() {
    // checkVehicleOffline is check-then-create, so two overlapping sweeps can
    // both see "no alert yet" and raise duplicates. Overlap happens when a
    // sweep outlasts the 5-minute interval or the scheduler double-fires
    // (observed locally after a clock jump). Skip if one is already running.
    // Note: this guards a single app instance only.
    if (this.sweepInProgress) {
      this.logger.warn('Previous fleet offline sweep still running - skipping this run');
      return;
    }
    this.sweepInProgress = true;
    try {
      this.logger.debug('Running fleet offline sweep');
      const vehicleIds: string[] = await this.telemetryModel.distinct('vehicleId').exec();
      for (const vehicleId of vehicleIds) {
        const latest = await this.telemetryModel
          .findOne({ vehicleId })
          .sort({ recordedAt: -1 })
          .exec();
        if (latest) {
          await this.checkVehicleOffline(vehicleId, latest.recordedAt);
        }
      }
    } finally {
      this.sweepInProgress = false;
    }
  }
}
