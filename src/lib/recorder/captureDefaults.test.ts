import { describe, expect, it, vi } from 'vitest';
import { captureDefaults } from './captureDefaults';
import { recallThreads, rememberThreads } from './threadChoice';
import { getCurrentPosition } from './geolocation';
import { t } from '$lib/i18n/index';

vi.mock('./threadChoice', () => ({ recallThreads: vi.fn(() => ['private']), rememberThreads: vi.fn() }));
vi.mock('./geolocation', () => ({ getCurrentPosition: vi.fn() }));

const visit = { action: 'record', id: '01949746-d859-753b-a689-476e2758ea97' } as const;

describe('visit form', () => {
  it('prefills the field visit and keeps Notes as the ordinary default', () => {
    const form = captureDefaults({ ...visit, title: 'Salon', participants: ['Zoé', 'Ali'] });
    expect(form).toMatchObject({ title: 'Salon', participants: 'Zoé\nAli', profile: { id: 'field_visit' } });
    expect(captureDefaults(visit).title).toBe(t().recorder.visitTitle);
    expect(captureDefaults()).toMatchObject({ title: '', participants: '', profile: { id: 'notes' } });
  });

  it('never restores or remembers the visit’s Threads', () => {
    const form = captureDefaults(visit);
    expect(form.threads([])).toEqual([]);
    form.remember(['chosen']);
    expect(recallThreads).not.toHaveBeenCalled();
    expect(rememberThreads).not.toHaveBeenCalled();
    const ordinary = captureDefaults();
    expect(ordinary.threads([])).toEqual(['private']);
    ordinary.remember(['work']);
    expect(rememberThreads).toHaveBeenCalledWith(['work']);
  });

  it('isolates successive visits and requests a fresh device fix each time', () => {
    const ordinary = captureDefaults();
    ordinary.geoCache.done = true;
    ordinary.geoCache.address = 'Private';
    const first = captureDefaults(visit);
    expect(first.geoCache.done).toBe(false);
    first.geoCache.address = 'First';
    first.geoCache.done = true;
    void first.position();
    const second = captureDefaults(visit);
    expect(second.geoCache).toMatchObject({ done: false, address: '', lat: null, lng: null });
    void second.position();
    expect(getCurrentPosition).toHaveBeenNthCalledWith(1, 0);
    expect(getCurrentPosition).toHaveBeenNthCalledWith(2, 0);
    expect(captureDefaults().geoCache.address).toBe('Private');
    void ordinary.position();
    expect(getCurrentPosition).toHaveBeenLastCalledWith();
  });
});
