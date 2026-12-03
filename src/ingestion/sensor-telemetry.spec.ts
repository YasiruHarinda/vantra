import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { IngestSensorTelemetryDto } from './dto/ingest-sensor-telemetry.dto';
import { IngestionService } from './ingestion.service';

// Same pipe options as main.ts, so this matches what the endpoint really does.
const pipe = new ValidationPipe({ whitelist: true, transform: true });
const validate = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: IngestSensorTelemetryDto });

const base = () => ({
  vehicleId: 'VH-00001',
  recordedAt: new Date(Date.now() - 60_000).toISOString(),
  lat: 6.93,
  lng: 79.85,
});

async function expectRejected(body: unknown, messagePart: string) {
  try {
    await validate(body);
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    const messages: string[] = (e as BadRequestException).getResponse()['message'];
    expect(messages.join(' | ')).toContain(messagePart);
    return;
  }
  throw new Error(`expected payload to be rejected (${messagePart})`);
}

describe('POST /ingestion/sensor-telemetry validation', () => {
  it('accepts a full valid reading', async () => {
    const dto = await validate({
      ...base(),
      batteryLevel: 87.5,
      engineDiagnostics: { temperatureC: 92, rpm: 2100, faultCodes: ['P0301', 'U0100'] },
    });
    expect(dto.batteryLevel).toBe(87.5);
    expect(dto.engineDiagnostics.faultCodes).toEqual(['P0301', 'U0100']);
  });

  it.each([0, 100])('accepts battery boundary %p', async (batteryLevel) => {
    await expect(validate({ ...base(), batteryLevel })).resolves.toBeDefined();
  });

  it.each([
    [{ batteryLevel: 140 }, 'batteryLevel must not be greater than 100'],
    [{ batteryLevel: -5 }, 'batteryLevel must not be less than 0'],
    [{ batteryLevel: '87%' }, 'batteryLevel must be a number'],
    [{ batteryLevel: '87' }, 'batteryLevel must be a number'],
    [{ engineDiagnostics: { temperatureC: 'hot' } }, 'temperatureC must be a number'],
    [{ engineDiagnostics: { temperatureC: 400 } }, 'temperatureC must not be greater than 215'],
    [{ engineDiagnostics: { temperatureC: -60 } }, 'temperatureC must not be less than -40'],
    [{ engineDiagnostics: { rpm: -1 } }, 'rpm must not be less than 0'],
    [{ engineDiagnostics: { rpm: 50_000 } }, 'rpm must not be greater than 10000'],
    [{ engineDiagnostics: { faultCodes: 'P0301' } }, 'faultCodes must be an array'],
    [{ engineDiagnostics: { faultCodes: ['P0301', 'banana'] } }, 'OBD-II code'],
    [{ engineDiagnostics: { faultCodes: ['p0301'] } }, 'OBD-II code'],
    [{ engineDiagnostics: 'broken' }, 'nested property engineDiagnostics must be either object or array'],
  ])('rejects %j', async (extra, message) => {
    await expectRejected({ ...base(), ...extra }, message);
  });

  it('rejects numbers sent as strings, e.g. "NaN"', async () => {
    await expectRejected({ ...base(), engineDiagnostics: { rpm: 'NaN' } }, 'rpm must be a number');
  });

  it('requires vehicleId, recordedAt, lat and lng', async () => {
    await expectRejected({ batteryLevel: 50 }, 'vehicleId should not be empty');
    await expectRejected({ batteryLevel: 50 }, 'recordedAt must be a valid ISO 8601 date string');
    await expectRejected({ batteryLevel: 50 }, 'lat must be a number');
  });

  it('silently drops unknown fields (whitelist), including inside engineDiagnostics', async () => {
    const dto: any = await validate({
      ...base(),
      batteryLevel: 50,
      driverName: 'x',
      engineDiagnostics: { rpm: 900, oilPressure: 40 },
    });
    expect(dto.driverName).toBeUndefined();
    expect(dto.engineDiagnostics.oilPressure).toBeUndefined();
  });
});

describe('IngestionService.ingestSensor', () => {
  let telemetryModel: { create: jest.Mock };
  let batteryAlerts: { checkReading: jest.Mock };
  let service: IngestionService;

  beforeEach(() => {
    telemetryModel = { create: jest.fn(async (doc) => ({ _id: 'e1', ...doc })) };
    batteryAlerts = { checkReading: jest.fn().mockResolvedValue({ action: 'none' }) };
    service = new IngestionService(telemetryModel as any, batteryAlerts as any);
  });

  it('runs the low-battery check on the stored reading', async () => {
    const dto = await validate({ ...base(), batteryLevel: 12 });
    await service.ingestSensor(dto);
    expect(batteryAlerts.checkReading).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'e1', vehicleId: 'VH-00001', batteryLevel: 12 }),
    );
  });

  it('skips the low-battery check when the reading has no battery level', async () => {
    const dto = await validate({ ...base(), engineDiagnostics: { rpm: 900 } });
    await service.ingestSensor(dto);
    expect(batteryAlerts.checkReading).not.toHaveBeenCalled();
  });

  it('still returns the stored reading if the low-battery check fails', async () => {
    batteryAlerts.checkReading.mockRejectedValue(new Error('alerts db down'));
    const dto = await validate({ ...base(), batteryLevel: 10 });
    await expect(service.ingestSensor(dto)).resolves.toMatchObject({ _id: 'e1', batteryLevel: 10 });
  });

  it('stores battery and diagnostics on the telemetry event', async () => {
    const dto = await validate({
      ...base(),
      batteryLevel: 42,
      engineDiagnostics: { temperatureC: 95, faultCodes: [] },
    });
    await service.ingestSensor(dto);

    const saved = telemetryModel.create.mock.calls[0][0];
    expect(saved).toMatchObject({
      vehicleId: 'VH-00001',
      location: { lat: 6.93, lng: 79.85 },
      batteryLevel: 42,
      engineDiagnostics: { temperatureC: 95, faultCodes: [] },
    });
    expect(saved.recordedAt).toBeInstanceOf(Date);
    expect(saved.engineDiagnostics).not.toHaveProperty('rpm');
  });

  it('rejects a reading with no sensor data (GPS-only belongs on /telemetry)', async () => {
    const dto = await validate(base());
    await expect(service.ingestSensor(dto)).rejects.toThrow('must include batteryLevel and/or engineDiagnostics');
    expect(telemetryModel.create).not.toHaveBeenCalled();
  });

  it('treats null sensor values as "not sent" and never stores null', async () => {
    const onlyNulls = await validate({ ...base(), batteryLevel: null, engineDiagnostics: { rpm: null } });
    await expect(service.ingestSensor(onlyNulls)).rejects.toThrow(BadRequestException);

    const mixed = await validate({ ...base(), batteryLevel: null, engineDiagnostics: { rpm: 800, temperatureC: null } });
    await service.ingestSensor(mixed);
    const saved = telemetryModel.create.mock.calls[0][0];
    expect(saved).not.toHaveProperty('batteryLevel');
    expect(saved.engineDiagnostics).toEqual({ rpm: 800 });
  });

  it('rejects an empty engineDiagnostics object', async () => {
    const dto = await validate({ ...base(), batteryLevel: 50, engineDiagnostics: {} });
    await expect(service.ingestSensor(dto)).rejects.toThrow('at least one of temperatureC, rpm, faultCodes');
  });

  it('rejects out-of-range coordinates', async () => {
    const dto = await validate({ ...base(), lat: 120, batteryLevel: 50 });
    await expect(service.ingestSensor(dto)).rejects.toThrow('Coordinates out of range');
  });

  it('rejects readings recorded in the future', async () => {
    const dto = await validate({
      ...base(),
      recordedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      batteryLevel: 50,
    });
    await expect(service.ingestSensor(dto)).rejects.toThrow('recordedAt cannot be in the future');
  });
});
