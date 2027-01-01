import { describe, expect, it } from 'vitest';
import { FlightWorkspaceSchema } from '@/modules/flight/dto';
import { purchaseWorkspace } from '@/modules/procurement/commands';
import { toWorkspaceView } from '@/modules/procurement/dto';

/**
 * Batch 1 release 1: the new workspace keys are read when the database sends
 * them, and have safe defaults when an older database does not. Synthetic.
 */

const HOLDER = 'a0000000-0000-4000-8000-000000000001';
const COLLEAGUE = { userId: 'a0000000-0000-4000-8000-000000000002', name: 'Synthetic Purchase Colleague' };
const TASK = '22222222-2222-4222-8222-222222222222';

const PURCHASE = {
  task: {
    taskId: TASK, dealReference: 'SYN-JOD-001', hotelName: 'Synthetic Hotel', city: 'Synthetic City', checkIn: '2026-12-10', checkOut: '2026-12-13', rooms: 1, adults: 2, children: 0,
    purchaseBudgetPaise: '4500000', status: 'supplier_confirmed', assigneeName: 'Synthetic Purchase', assignedToYou: false, branchName: 'Jodhpur', createdAt: '2026-10-03T05:00:00Z',
    supplierConfirmedAt: '2026-10-04T05:00:00Z', roomType: null, mealPlan: null, inclusions: null, specialRequests: null, confirmedAt: '2026-10-03T04:00:00Z', confirmedByName: 'Synthetic Sales',
    versionNo: 1, canClaim: false,
  },
  canWork: false, canRelease: false, canReassign: false, canApproveOverBudget: false, assigneeUserId: HOLDER, reassignCandidates: [], gateIssue: null, issues: [], supplierReference: 'SYN-CONF-0001',
  selectedQuoteId: null, supplierConfirmedByName: 'Synthetic Purchase', quotes: [], costVersions: [], evidence: [],
};

const read = async (over: Record<string, unknown>) => {
  const record = await purchaseWorkspace({ rpc: async () => ({ data: { ...PURCHASE, ...over }, error: null }) } as never, TASK);
  return toWorkspaceView(record!, []);
};

describe('Purchase workspace', () => {
  it('reads the three keys', async () => {
    const view = await read({ canMoveFinished: true, moveCandidates: [COLLEAGUE], changeWaiting: { refNo: 'CR-2026-000001' } });
    expect(view).toMatchObject({ canMoveFinished: true, moveCandidates: [COLLEAGUE], changeWaiting: { refNo: 'CR-2026-000001' }, assigneeUserId: HOLDER });
  });

  it('a null change stays null', async () => {
    expect((await read({ canMoveFinished: false, moveCandidates: [], changeWaiting: null })).changeWaiting).toBeNull();
  });

  it('an older database: nothing to move, no change waiting', async () => {
    expect(await read({})).toMatchObject({ canMoveFinished: false, moveCandidates: [], changeWaiting: null });
  });
});

describe('Flight workspace', () => {
  const Keys = FlightWorkspaceSchema.pick({ canMoveFinished: true, moveAssigneeUserId: true, moveCandidates: true });

  it('reads the three keys', () => {
    const sent = { canMoveFinished: true, moveAssigneeUserId: HOLDER, moveCandidates: [{ ...COLLEAGUE, name: 'Synthetic Flight Colleague' }] };
    expect(Keys.parse(sent)).toEqual(sent);
  });

  it('an older database: nothing to move', () => {
    expect(Keys.parse({})).toEqual({ canMoveFinished: false, moveAssigneeUserId: null, moveCandidates: [] });
  });
});
