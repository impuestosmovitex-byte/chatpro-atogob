import { preventiveFollowup } from './preventive-followup-policy';
describe('preventive followup', () => {
  const now = Date.parse('2026-12-26T15:00:00Z');
  const at = (h: number) => new Date(now - 3600000*h).toISOString();
  const base = {status:'human',lastInboundAt:at(15),lastAdvisorAt:null,latestAuthor:'customer',now};
  it('returns assigned unresolved chat to AI after 15h',()=>expect(preventiveFollowup(base)).toBe('return_to_ai'));
  it('returns an assigned unresolved handoff after 15h',()=>expect(preventiveFollowup({...base,latestAuthor:'ai',pendingHandoff:true})).toBe('return_to_ai'));
  it('does not interrupt recent assignment',()=>expect(preventiveFollowup({...base,takenAt:at(1)})).toBeNull());
  it('does not send before 15h',()=>expect(preventiveFollowup({...base,lastInboundAt:at(14.99)})).toBeNull());
  it('keeps answered chat untouched',()=>expect(preventiveFollowup({...base,lastAdvisorAt:at(1)})).toBeNull());
  it('waits until hour 23 for an unassigned handoff',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(22.99)})).toBeNull());
  it('sends confirmation without removing waiting case',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23)})).toBe('preserve_waiting'));
  it('keeps handoff when latest AI message is a transfer notice',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23),latestAuthor:'assistant',pendingHandoff:true})).toBe('preserve_waiting'));
  it('rejects expired and near-expiry messages',()=>{expect(preventiveFollowup({...base,lastInboundAt:at(24)})).toBeNull();expect(preventiveFollowup({...base,lastInboundAt:at(23.99)})).toBeNull()});
  it('does not send twice in same window',()=>expect(preventiveFollowup({...base,alreadyAttempted:true})).toBeNull());
  it('ignores closed and AI chats',()=>{expect(preventiveFollowup({...base,status:'closed'})).toBeNull();expect(preventiveFollowup({...base,status:'ai'})).toBeNull()});
  it('keeps assigned waiting chat untouched',()=>expect(preventiveFollowup({...base,status:'waiting',lastInboundAt:at(23),assigned:true})).toBeNull());
  it('rejects missing and future inbound dates',()=>{expect(preventiveFollowup({...base,lastInboundAt:null})).toBeNull();expect(preventiveFollowup({...base,lastInboundAt:at(-1)})).toBeNull()});
});
