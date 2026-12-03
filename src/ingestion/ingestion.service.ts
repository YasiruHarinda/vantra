import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { TelemetryEvent, TelemetryEventDocument } from './schemas/telemetry-event.schema';
import { IngestTelemetryDto } from './dto/ingest-telemetry.dto';
import { IngestSensorTelemetryDto } from './dto/ingest-sensor-telemetry.dto';
import { isNotFuture, isPlausibleCoordinate } from './ingestion.validators';
import { BatteryAlertService } from '../alerting/battery-alert.service';

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    @InjectModel(TelemetryEvent.name) private telemetryModel: Model<TelemetryEventDocument>,
    private readonly batteryAlerts: BatteryAlertService,
  ) {}

  async ingest(dto: IngestTelemetryDto) {
    if (!isPlausibleCoordinate(dto.lat, dto.lng)) {
      throw new BadRequestException('Coordinates out of range');
    }
    if (!isNotFuture(dto.recordedAt)) {
      throw new BadRequestException('recordedAt cannot be in the future');
    }
    const event = await this.telemetryModel.create({
      vehicleId: dto.vehicleId,
      recordedAt: new Date(dto.recordedAt),
      location: { lat: dto.lat, lng: dto.lng },
    });
    return event;
  }

  async ingestSensor(dto: IngestSensorTelemetryDto) {
    if (!isPlausibleCoordinate(dto.lat, dto.lng)) {
      throw new BadRequestException('Coordinates out of range');
    }
    if (!isNotFuture(dto.recordedAt)) {
      throw new BadRequestException('recordedAt cannot be in the future');
    }

    // @IsOptional() lets null through unvalidated, so treat null exactly like
    // "not sent" and never persist it - the collection already has enough
    // inconsistently-typed battery values (VANTRA-512).
    const present = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

    const diagnostics = present(dto.engineDiagnostics) ? dto.engineDiagnostics : undefined;
    const engineDiagnostics: Record<string, unknown> = {};
    if (diagnostics) {
      // Copy known fields explicitly so we never persist a class instance
      // or anything the validator didn't check.
      if (present(diagnostics.temperatureC)) engineDiagnostics.temperatureC = diagnostics.temperatureC;
      if (present(diagnostics.rpm)) engineDiagnostics.rpm = diagnostics.rpm;
      if (present(diagnostics.faultCodes)) engineDiagnostics.faultCodes = diagnostics.faultCodes;
    }
    const hasDiagnostics = Object.keys(engineDiagnostics).length > 0;

    if (diagnostics && !hasDiagnostics) {
      throw new BadRequestException(
        'engineDiagnostics must include at least one of temperatureC, rpm, faultCodes',
      );
    }
    if (!present(dto.batteryLevel) && !hasDiagnostics) {
      throw new BadRequestException(
        'Sensor reading must include batteryLevel and/or engineDiagnostics (use /ingestion/telemetry for GPS-only)',
      );
    }

    const event = await this.telemetryModel.create({
      vehicleId: dto.vehicleId,
      recordedAt: new Date(dto.recordedAt),
      location: { lat: dto.lat, lng: dto.lng },
      ...(present(dto.batteryLevel) && { batteryLevel: dto.batteryLevel }),
      ...(hasDiagnostics && { engineDiagnostics }),
    });

    if (present(dto.batteryLevel)) {
      // The reading is already stored; an alerting failure must not turn a
      // successful ingest into an error (the device would retry and duplicate it).
      try {
        await this.batteryAlerts.checkReading({
          _id: event._id,
          vehicleId: event.vehicleId,
          recordedAt: event.recordedAt,
          batteryLevel: dto.batteryLevel,
        });
      } catch (err) {
        this.logger.error(`Low-battery check failed for ${dto.vehicleId}: ${(err as Error).message}`);
      }
    }

    return event;
  }
}
