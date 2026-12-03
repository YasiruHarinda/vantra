import { BatteryAlertService, LOW_BATTERY } from './battery-alert.service';

const HOUR = 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);

/** Minimal in-memory Mongo stand-in supporting the operators the service uses. */
function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    const v = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('$gte' in cond && !(v >= cond.$gte)) return false;
      if ('$gt' in cond && !(v > cond.$gt)) return false;
      if ('$in' in cond && !cond.$in.includes(v)) return false;
      if ('$ne' in cond && v === cond.$ne) return false;
      return true;
    }
    return (v ?? null) === cond;
  });
}

function query(rows: Record<string, any>[], filter: Record<string, any>) {
  let result = rows.filter((r) => matches(r, filter));
  const q: any = {
    sort: (s: Record<string, 1 | -1>) => {
      const [[k, dir]] = Object.entries(s);
      result = [...result].sort((a, b) => (a[k] > b[k] ? dir : -dir));
      return q;
    },
    select: () => q,
    exec: async () => result[0] ?? null,
  };
  return q;
}

function setup({ alerts = [] as any[], telemetry = [] as any[], vehicles = [] as any[] } = {}) {
  const alertModel = {
    rows: alerts,
    findOne: jest.fn((f) => query(alerts, f)),
    create: jest.fn(async (doc) => {
      const row = { _id: `a${alerts.length + 1}`, createdAt: new Date(), resolvedAt: null, ...doc };
      alerts.push(row);
      return row;
    }),
    updateMany: jest.fn((f, update) => ({
      exec: async () => {
        const hit = alerts.filter((a) => matches(a, f));
        hit.forEach((a) => Object.assign(a, update));
        return { modifiedCount: hit.length };
      },
    })),
  };
  const telemetryModel = { findOne: jest.fn((f) => query(telemetry, f)) };
  const vehiclesService = {
    findByVehicleId: jest.fn(async (id: string) => vehicles.find((v) => v.vehicleId === id) ?? null),
  };
  const service = new BatteryAlertService(alertModel as any, telemetryModel as any, vehiclesService as any);
  const read = (batteryLevel: number, vehicleId = 'v1', recordedAt = new Date()) =>
    service.checkReading({ _id: `e-${Math.random()}`, vehicleId, recordedAt, batteryLevel });
  return { service, alerts, alertModel, read };
}

const standard = { vehicleId: 'v1', priority: false };
const pharma = { vehicleId: 'v1', priority: true };

describe('BatteryAlertService - standard vehicles', () => {
  it('does nothing at or above 30%', async () => {
    const { read, alerts } = setup({ vehicles: [standard] });
    expect((await read(30)).action).toBe('none');
    expect(alerts).toHaveLength(0);
  });

  it('raises a warning below 30% and a critical below 15%', async () => {
    const { read, alerts } = setup({ vehicles: [standard] });
    await read(29.9);
    await read(14.9);
    expect(alerts.map((a) => [a.type, a.severity, a.batteryLevel])).toEqual([
      [LOW_BATTERY, 'warning', 29.9],
      [LOW_BATTERY, 'critical', 14.9],
    ]);
  });

  it('sends at most one warning per vehicle per day', async () => {
    const { read, alerts } = setup({ vehicles: [standard] });
    await read(28);
    const second = await read(25);
    expect(second).toMatchObject({ action: 'suppressed' });
    expect(alerts).toHaveLength(1);
  });

  it('always lets an escalation to critical through, then caps critical too', async () => {
    const { read, alerts } = setup({ vehicles: [standard] });
    await read(28);
    expect((await read(14)).action).toBe('alerted');
    expect((await read(10)).action).toBe('suppressed');
    expect((await read(20)).action).toBe('suppressed'); // a warning after a critical today adds nothing
    expect(alerts).toHaveLength(2);
  });

  it('warns again once the previous warning is more than 24h old', async () => {
    const { read, alerts } = setup({
      vehicles: [standard],
      alerts: [{ vehicleId: 'v1', type: LOW_BATTERY, severity: 'warning', batteryLevel: 29, createdAt: hoursAgo(25), resolvedAt: null }],
    });
    expect((await read(27)).action).toBe('alerted');
    expect(alerts).toHaveLength(2);
  });

  it('is not suppressed by offline alerts or by other vehicles', async () => {
    const { read } = setup({
      vehicles: [standard],
      alerts: [
        { vehicleId: 'v1', type: 'vehicle-offline', createdAt: hoursAgo(1), resolvedAt: null },
        { vehicleId: 'v2', type: LOW_BATTERY, severity: 'critical', batteryLevel: 5, createdAt: hoursAgo(1), resolvedAt: null },
      ],
    });
    expect((await read(20)).action).toBe('alerted');
  });

  it('treats vehicles missing from the registry as standard', async () => {
    const { read } = setup({ vehicles: [] });
    await read(25, 'ghost');
    expect((await read(24, 'ghost')).action).toBe('suppressed');
  });
});

describe('BatteryAlertService - priority (pharma) vehicles', () => {
  it('alerts on every further 1-point drop, with no daily cap', async () => {
    const { read, alerts } = setup({ vehicles: [pharma] });
    expect((await read(29)).action).toBe('alerted');
    expect((await read(28)).action).toBe('alerted');
    expect((await read(27)).action).toBe('alerted');
    expect(alerts.map((a) => a.batteryLevel)).toEqual([29, 28, 27]);
  });

  it('does not re-alert on a repeated or barely-changed reading (e.g. duplicates)', async () => {
    const { read, alerts } = setup({ vehicles: [pharma] });
    await read(25);
    expect((await read(25)).action).toBe('suppressed');
    expect((await read(24.5)).action).toBe('suppressed');
    expect(alerts).toHaveLength(1);
  });

  it('escalates to critical immediately', async () => {
    const { read, alerts } = setup({ vehicles: [pharma] });
    await read(15.5);
    expect((await read(14.9)).action).toBe('alerted');
    expect(alerts[1].severity).toBe('critical');
  });
});

describe('BatteryAlertService - recovery and late data', () => {
  it('resolves open low-battery alerts when the battery recovers, but leaves offline alerts alone', async () => {
    const { read, alerts } = setup({
      vehicles: [standard],
      alerts: [
        { vehicleId: 'v1', type: LOW_BATTERY, severity: 'warning', batteryLevel: 25, createdAt: hoursAgo(2), resolvedAt: null },
        { vehicleId: 'v1', type: 'vehicle-offline', createdAt: hoursAgo(2), resolvedAt: null },
      ],
    });
    expect(await read(80)).toEqual({ action: 'resolved', count: 1 });
    expect(alerts[0].resolvedAt).toBeInstanceOf(Date);
    expect(alerts[1].resolvedAt).toBeNull();
  });

  it('ignores a late-arriving reading when a newer one already exists', async () => {
    const { read, alerts } = setup({
      vehicles: [standard],
      telemetry: [{ _id: 'newer', vehicleId: 'v1', recordedAt: hoursAgo(1), batteryLevel: 90 }],
    });
    const result = await read(10, 'v1', hoursAgo(3));
    expect(result.action).toBe('none');
    expect(alerts).toHaveLength(0);
  });
});
