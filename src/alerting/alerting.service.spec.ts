import { AlertingService } from './alerting.service';

const MIN = 60 * 1000;
const minutesAgo = (m: number) => new Date(Date.now() - m * MIN);

/**
 * In-memory stand-in for the Alert model. findOne() evaluates the filter the
 * service actually builds (vehicleId, type, resolvedAt, createdAt range), so
 * these tests exercise the real suppression query rather than a canned answer.
 */
function fakeAlertModel(existing: Array<Record<string, any>>) {
  const matches = (doc: Record<string, any>, filter: Record<string, any>) =>
    Object.entries(filter).every(([key, cond]) => {
      const value = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        if ('$gte' in cond && !(value >= cond.$gte)) return false;
        if ('$gt' in cond && !(value > cond.$gt)) return false;
        return true;
      }
      return (value ?? null) === cond;
    });

  return {
    alerts: existing,
    findOne: jest.fn((filter) => ({
      exec: jest.fn().mockResolvedValue(existing.find((a) => matches(a, filter)) ?? null),
    })),
    create: jest.fn(async (doc) => {
      // Simulate write latency, so concurrent callers can interleave like they do against Mongo.
      await new Promise((r) => setTimeout(r, 5));
      const created = { _id: `alert-${existing.length + 1}`, createdAt: new Date(), resolvedAt: null, ...doc };
      existing.push(created);
      return created;
    }),
    find: jest.fn(),
  };
}

describe('AlertingService offline alerting', () => {
  const telemetryModel: any = { distinct: jest.fn(), findOne: jest.fn() };

  it('does not alert while the vehicle is within the offline threshold', async () => {
    const alertModel = fakeAlertModel([]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    expect(await service.checkVehicleOffline('v1', minutesAgo(10))).toBeNull();
    expect(alertModel.create).not.toHaveBeenCalled();
  });

  it('raises an alert when a vehicle first goes offline', async () => {
    const alertModel = fakeAlertModel([]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    const result = await service.checkVehicleOffline('v1', minutesAgo(20));
    expect(result).toMatchObject({ vehicleId: 'v1', type: 'vehicle-offline' });
  });

  it('raises only one alert for a single continuous outage, however often the sweep runs', async () => {
    // Original complaint behind 3775723: the 5-minute sweep kept re-alerting
    // for the same outage once the short debounce window lapsed.
    const alertModel = fakeAlertModel([]);
    const service = new AlertingService(alertModel as any, telemetryModel);
    const lastSeen = minutesAgo(8 * 60); // offline for 8 hours, beyond any time window

    await service.checkVehicleOffline('v1', lastSeen);
    // Pretend the first alert was raised hours ago, right after the outage began.
    alertModel.alerts[0].createdAt = minutesAgo(8 * 60 - 16);

    for (let i = 0; i < 5; i++) {
      expect(await service.checkVehicleOffline('v1', lastSeen)).toBeNull();
    }
    expect(alertModel.create).toHaveBeenCalledTimes(1);
  });

  it('does not re-alert for the same outage after ops resolve the alert', async () => {
    const lastSeen = minutesAgo(60);
    const alertModel = fakeAlertModel([
      { vehicleId: 'v1', type: 'vehicle-offline', createdAt: minutesAgo(44), resolvedAt: minutesAgo(30) },
    ]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    expect(await service.checkVehicleOffline('v1', lastSeen)).toBeNull();
  });

  it('alerts again when the vehicle comes back and then goes offline again (VANTRA-441)', async () => {
    // Outage 1 began 3h ago and was alerted + resolved. The vehicle then
    // reported 20 minutes ago and has gone silent again: a new, real outage
    // well inside the old 6h debounce window.
    const alertModel = fakeAlertModel([
      { vehicleId: 'v1', type: 'vehicle-offline', createdAt: minutesAgo(160), resolvedAt: minutesAgo(90) },
    ]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    const result = await service.checkVehicleOffline('v1', minutesAgo(20));
    expect(result).toMatchObject({ vehicleId: 'v1', type: 'vehicle-offline' });
  });

  it('alerts for a new outage even if the previous outage alert was never resolved (VANTRA-441)', async () => {
    // Nothing auto-resolves offline alerts, so an old unresolved alert must
    // not silence a later, separate outage.
    const alertModel = fakeAlertModel([
      { vehicleId: 'v1', type: 'vehicle-offline', createdAt: minutesAgo(160), resolvedAt: null },
    ]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    const result = await service.checkVehicleOffline('v1', minutesAgo(20));
    expect(result).toMatchObject({ vehicleId: 'v1', type: 'vehicle-offline' });
  });

  it('does not raise duplicates when two sweeps overlap', async () => {
    const alertModel = fakeAlertModel([]);
    const sweepTelemetry: any = {
      distinct: jest.fn(() => ({ exec: jest.fn().mockResolvedValue(['v1']) })),
      findOne: jest.fn(() => ({
        sort: () => ({
          // Small delay so the second sweep starts while the first is mid-flight.
          exec: () => new Promise((r) => setTimeout(() => r({ recordedAt: minutesAgo(20) }), 10)),
        }),
      })),
    };
    const service = new AlertingService(alertModel as any, sweepTelemetry);

    await Promise.all([service.sweepFleetForOffline(), service.sweepFleetForOffline()]);

    expect(alertModel.create).toHaveBeenCalledTimes(1);
  });

  it("does not let another vehicle's alert suppress this one", async () => {
    const alertModel = fakeAlertModel([
      { vehicleId: 'v2', type: 'vehicle-offline', createdAt: minutesAgo(1), resolvedAt: null },
    ]);
    const service = new AlertingService(alertModel as any, telemetryModel);

    expect(await service.checkVehicleOffline('v1', minutesAgo(20))).not.toBeNull();
  });
});
