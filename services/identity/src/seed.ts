import type { IdentityService } from './identity.js';

/** Demo accounts (documented in SETUP.md). All share the password in DEMO_PASSWORD. */
export async function seedDemoUsers(svc: IdentityService, password: string) {
  const users = [
    { id: 'u-state-1', username: 'state', name: 'Priya Menon (State Office)', role: 'STATE' as const },
    { id: 'u-quality-1', username: 'quality', name: 'Arun Pillai (Quality Team)', role: 'QUALITY' as const },
    { id: 'u-officer-1', username: 'officer1', name: 'Kavitha Rao', role: 'DISTRICT_OFFICER' as const, districtId: 'district-1' },
    { id: 'u-officer-2', username: 'officer2', name: 'Sanjay Gupta', role: 'DISTRICT_OFFICER' as const, districtId: 'district-1' },
    { id: 'u-officer-3', username: 'officer3', name: 'Fatima Sheikh', role: 'DISTRICT_OFFICER' as const, districtId: 'district-1' },
    { id: 'u-officer-4', username: 'officer4', name: 'Rahul Verma', role: 'DISTRICT_OFFICER' as const, districtId: 'district-2' },
    { id: 'u-centre-a', username: 'centre-a', name: 'Sunrise Skills Centre', role: 'CENTRE' as const, centreId: 'centre-a', districtId: 'district-1' },
    { id: 'u-centre-b', username: 'centre-b', name: 'Lakeview Training Institute', role: 'CENTRE' as const, centreId: 'centre-b', districtId: 'district-2' },
  ];
  for (const u of users) await svc.upsertUser({ ...u, password });
}
