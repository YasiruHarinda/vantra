// Q1: How many vehicles exist, by each possible definition?
const V = db.vehicles, T = db.telemetryevents;
const now = Date.now(), H = 3600e3;
const pct = (a, b) => (100 * a / b).toFixed(2) + '%';

print('== Registry (what /dashboard/fleet-overview returns)');
const reg = V.countDocuments();
print('vehicles docs:', reg, ' distinct vehicleId:', V.distinct('vehicleId').length);
print('by status:', JSON.stringify(V.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]).toArray()));
print('by fleet:', JSON.stringify(V.aggregate([{ $group: { _id: '$fleetName', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray()));
print('vehicleId format anomalies:', V.countDocuments({ vehicleId: { $not: /^VH-\d{5}$/ } }));
print('createdAt range:', JSON.stringify(V.aggregate([{ $group: { _id: null, min: { $min: '$createdAt' }, max: { $max: '$createdAt' } } }]).toArray()));

print('\n== Telemetry side');
const tIds = T.distinct('vehicleId');
const regIds = new Set(V.distinct('vehicleId'));
print('events:', T.countDocuments(), ' distinct vehicleIds reporting:', tIds.length);
print('telemetry vehicleIds not in registry (orphans):', tIds.filter(id => !regIds.has(id)).length);
print('registered vehicles with no telemetry at all:', [...regIds].filter(id => !tIds.includes(id)).length);

print('\n== Latest reading per vehicle (by recordedAt, as dashboard/alerting do)');
const latest = T.aggregate([
  { $group: { _id: '$vehicleId', lastRecorded: { $max: '$recordedAt' }, lastReceived: { $max: '$receivedAt' }, n: { $sum: 1 } } },
], { allowDiskUse: true }).toArray();
const ago = (d) => (now - d.getTime()) / H;
const buckets = [0.25, 1, 3, 4, 6, 24, 24 * 7];
for (const b of buckets) {
  print(`  last recordedAt within ${b}h:`, latest.filter(x => ago(x.lastRecorded) <= b).length,
        `| last receivedAt within ${b}h:`, latest.filter(x => ago(x.lastReceived) <= b).length);
}
const lr = latest.map(x => ago(x.lastRecorded)).sort((a, b) => a - b);
print('  hours since last recordedAt: min', lr[0].toFixed(2), 'median', lr[lr.length >> 1].toFixed(2), 'max', lr[lr.length - 1].toFixed(2));
const counts = latest.map(x => x.n).sort((a, b) => a - b);
print('  events per vehicle: min', counts[0], 'median', counts[counts.length >> 1], 'max', counts[counts.length - 1]);

print('\n== Time span of the dataset');
printjson(T.aggregate([{ $group: { _id: null, minRec: { $min: '$recordedAt' }, maxRec: { $max: '$recordedAt' }, minRecv: { $min: '$receivedAt' }, maxRecv: { $max: '$receivedAt' } } }]).toArray());

print('\n== Users / tenancy');
print('users:', db.users.countDocuments(), JSON.stringify(db.users.find({}, { _id: 0, email: 1, role: 1 }).toArray()));
print('any fleet/tenant field on users:', db.users.countDocuments({ $or: [{ fleetName: { $exists: true } }, { tenantId: { $exists: true } }, { fleetId: { $exists: true } }] }));
