// Q3: what the dashboard's "latest reading per vehicle" looks like
const T = db.telemetryevents;
const agg = (p) => T.aggregate(p, { allowDiskUse: true }).toArray();
const pct = (a, b) => `${a} (${(100 * a / b).toFixed(1)}%)`;

// Same choice as DashboardService.getVehicleStatuses: sort by recordedAt desc, take first.
const byRecorded = agg([
  { $sort: { vehicleId: 1, recordedAt: -1 } },
  { $group: { _id: '$vehicleId', doc: { $first: '$$ROOT' } } },
]);
const byReceived = new Map(agg([
  { $sort: { vehicleId: 1, receivedAt: -1 } },
  { $group: { _id: '$vehicleId', doc: { $first: '$$ROOT' } } },
]).map(x => [x._id, x.doc]));
const n = byRecorded.length;
print('vehicles:', n);
print('latest reading has NO location (can\'t be placed on map):', pct(byRecorded.filter(x => !x.doc.location).length, n));
print('latest reading has NO battery:', pct(byRecorded.filter(x => x.doc.batteryLevel === undefined).length, n));
print('latest battery is a string:', pct(byRecorded.filter(x => typeof x.doc.batteryLevel === 'string').length, n));
print('latest-by-recordedAt is NOT the most recently received event:',
  pct(byRecorded.filter(x => String(x.doc._id) !== String(byReceived.get(x._id)._id)).length, n));

// Using the newest event that actually has a location instead
const withLoc = agg([
  { $match: { location: { $exists: true } } },
  { $sort: { vehicleId: 1, recordedAt: -1 } },
  { $group: { _id: '$vehicleId', rec: { $first: '$recordedAt' } } },
]);
print('vehicles that DO have some located reading:', withLoc.length);

print('\nReporting cadence (median gap between consecutive receivedAt per vehicle, minutes):');
const cad = agg([
  { $match: { vehicleId: { $in: ['VH-00001', 'VH-00500', 'VH-01000', 'VH-02000'] } } },
  { $sort: { vehicleId: 1, receivedAt: 1 } },
  { $group: { _id: '$vehicleId', t: { $push: '$receivedAt' } } },
]);
cad.forEach(c => {
  const g = []; for (let i = 1; i < c.t.length; i++) g.push((c.t[i] - c.t[i - 1]) / 60000);
  g.sort((a, b) => a - b);
  print(' ', c._id, 'median', g[g.length >> 1].toFixed(1), 'min', g[0].toFixed(1), 'max', g[g.length - 1].toFixed(1));
});

print('\nOut-of-order arrivals (event recordedAt earlier than the previous received event of same vehicle):');
const ooo = agg([
  { $setWindowFields: { partitionBy: '$vehicleId', sortBy: { receivedAt: 1 }, output: { prevRec: { $shift: { output: '$recordedAt', by: -1 } } } } },
  { $match: { $expr: { $and: [{ $ne: ['$prevRec', null] }, { $lt: ['$recordedAt', '$prevRec'] }] } } },
  { $group: { _id: null, n: { $sum: 1 }, v: { $addToSet: '$vehicleId' } } },
  { $project: { _id: 0, n: 1, vehicles: { $size: '$v' } } },
]);
printjson(ooo);
print('total events:', T.countDocuments());
