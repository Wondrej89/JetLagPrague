import {expect,it,vi} from 'vitest';
import {LocalGameSession} from './runtime';
import {gameFixture} from '../../game-core/src/test-fixtures';
it('uses a role-bound transport and saves the common state, without exposing an admin state in hunter views',async()=>{
 const f=await gameFixture(),save=vi.fn(),session=new LocalGameSession(f.state,f.env,save),hunter=session.transport('hunter'),notify=vi.fn(),unsubscribe=hunter.subscribe(notify);
 await expect(hunter.send({type:'lock_station',stopId:f.station.id})).rejects.toThrow('oprávnění');expect(session.state.station).toBeNull();await hunter.send({type:'walking',value:true});expect(save).toHaveBeenCalledTimes(1);expect(notify).toHaveBeenCalledTimes(1);expect(hunter.getView()).not.toHaveProperty('station');expect(hunter.getView()).not.toHaveProperty('drawPile');unsubscribe();
 const old=session.state;session.advance(3000);expect(session.state.now).toBe(old.now+3000);expect(session.state.fixes).toEqual({});expect(()=>new LocalGameSession({...old,mode:'live'},f.env,save)).toThrow('simulaci');
});
