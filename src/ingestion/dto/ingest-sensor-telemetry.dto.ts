import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

// Ranges below are deliberately "physically possible", not "healthy":
// we want to store a real overheating engine or a flat battery, and only
// reject readings that can't be true (sensor garbage, unit mix-ups, typos).

/** Standard OBD-II diagnostic trouble code, e.g. P0301 (P/C/B/U + 4 chars). */
export const OBD2_FAULT_CODE = /^[PCBU][0-3][0-9A-F]{3}$/;

export class EngineDiagnosticsDto {
  // Engine coolant temperature, degrees Celsius. -40..215 is the range a
  // standard OBD-II coolant temperature sensor can report.
  @IsOptional()
  @IsNumber()
  @Min(-40)
  @Max(215)
  temperatureC?: number;

  // Engine speed. Commercial vans redline around 6,500 rpm; anything above
  // 10,000 is a sensor fault rather than a real reading.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10_000)
  rpm?: number;

  // Active fault codes. Empty array = "checked, no faults".
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @Matches(OBD2_FAULT_CODE, {
    each: true,
    message: 'faultCodes must only contain OBD-II codes like P0301 (P/C/B/U + 4 uppercase hex chars)',
  })
  faultCodes?: string[];
}

/**
 * Payload for POST /ingestion/sensor-telemetry (VANTRA-538).
 * A full device reading: position plus at least one sensor value.
 */
export class IngestSensorTelemetryDto {
  @IsString()
  @IsNotEmpty()
  vehicleId: string;

  @IsDateString()
  recordedAt: string;

  @IsNumber()
  lat: number;

  @IsNumber()
  lng: number;

  // State of charge, percent. Numeric only: legacy "87%" strings are what
  // made this field inconsistent in the collection (VANTRA-512).
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  batteryLevel?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => EngineDiagnosticsDto)
  engineDiagnostics?: EngineDiagnosticsDto;
}
