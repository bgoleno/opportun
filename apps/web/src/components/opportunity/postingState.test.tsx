// The two posting-reconciliation indicators (design D8, D9, D10, D13). The background board
// search changes nothing when it cannot settle the posting, so the user has to be told, and
// told somewhere they will act on: a banner on the opportunity, and a mark on the pipeline
// card so it is visible without opening anything.
import { sha256Hex } from '@opportun/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockApi, renderWithProviders, toastRegion, type ApiCall } from '@/test/render';
import { qk, type OpportunityView } from '@/lib/opportunities';
import { useOpportunity } from './api';
import {
  PostingConfirmedStatus,
  PostingStateBanner,
  RederiveFromCaptureAction,
} from './PostingStateBanner';
import { DetailsPanel } from './DetailsPanel';

const opp = (over: Partial<OpportunityView> = {}): OpportunityView =>
  ({
    id: 'opp-1',
    userId: 'u1',
    companyId: 'c1',
    companyName: 'Soylent',
    title: 'Staff Product Manager',
    descriptionMd: null,
    postingUrl: null,
    sourceKind: 'discovery',
    sourceRef: null,
    location: null,
    remote: null,
    compNote: null,
    stage: 'interested',
    stageDetail: null,
    closedReason: null,
    dismissedReason: null,
    priority: 2,
    atsJobRef: null,
    postingState: null,
    postingStateDetail: null,
    descriptionIsUserWritten: false,
    hasCapturedPage: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }) as OpportunityView;

// renderWithProviders mounts through a TanStack router, which resolves asynchronously: an
// assertion made before it has rendered passes whatever the component does. Every test waits
// on the anchor first, including the ones asserting the banner is absent.
function show(o: OpportunityView) {
  renderWithProviders(
    <>
      <span data-testid="anchor" />
      <PostingStateBanner opp={o} />
    </>,
  );
  return screen.findByTestId('anchor');
}

describe('PostingStateBanner', () => {
  it('shows nothing when no board search was ever attempted', async () => {
    await show(opp());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows nothing when the posting is confirmed', async () => {
    await show(opp({ postingState: 'confirmed' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('says the board is being checked while the job runs', async () => {
    await show(opp({ postingState: 'searching' }));
    expect(screen.getByRole('status')).toHaveTextContent(/checking .*job board/i);
    // Nothing to do yet, so nothing to press.
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers Choose posting when several rows matched', async () => {
    await show(opp({ postingState: 'needs_review', postingStateDetail: 'ambiguous' }));
    expect(screen.getByRole('status')).toHaveTextContent(/several postings/i);
    expect(screen.getByRole('button', { name: /choose posting/i })).toBeInTheDocument();
  });

  it('offers Look again when the board carried no match', async () => {
    await show(opp({ postingState: 'needs_review', postingStateDetail: 'none_found' }));
    expect(screen.getByRole('button', { name: /look again/i })).toBeInTheDocument();
  });

  it('offers Add board when the company has none', async () => {
    await show(opp({ postingState: 'needs_review', postingStateDetail: 'no_board' }));
    expect(screen.getByRole('status')).toHaveTextContent(/no job board/i);
    expect(screen.getByRole('button', { name: /add board/i })).toBeInTheDocument();
  });

  it('explains that an edit of your own blocked the merge', async () => {
    await show(opp({ postingState: 'needs_review', postingStateDetail: 'edited' }));
    expect(screen.getByRole('status')).toHaveTextContent(/you edited this description/i);
  });

  it.each(['ambiguous', 'none_found', 'no_board', 'failed'] as const)(
    'offers Confirm alongside the board action for %s (issue #250)',
    async (detail) => {
      await show(opp({ postingState: 'needs_review', postingStateDetail: detail }));
      expect(screen.getByRole('button', { name: /^confirm$/i })).toBeInTheDocument();
    },
  );

  it('does not offer Confirm for edited: Review board copy already resolves it', async () => {
    await show(opp({ postingState: 'needs_review', postingStateDetail: 'edited' }));
    expect(screen.queryByRole('button', { name: /^confirm$/i })).not.toBeInTheDocument();
  });

  it('calls onConfirm when Confirm is pressed', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <PostingStateBanner
        opp={opp({ postingState: 'needs_review', postingStateDetail: 'none_found' })}
        onConfirm={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /^confirm$/i }));
    expect(called).toBe(1);
  });
});

describe('PostingConfirmedStatus (issue #255)', () => {
  it('shows nothing when the posting is not confirmed', async () => {
    renderWithProviders(
      <>
        <span data-testid="anchor" />
        <PostingConfirmedStatus
          opp={opp({ postingState: 'needs_review', postingStateDetail: 'none_found' })}
          onRefetch={() => {}}
        />
      </>,
    );
    await screen.findByTestId('anchor');
    expect(screen.queryByRole('button', { name: /refetch/i })).not.toBeInTheDocument();
  });

  it('shows the board-match provenance and a Refetch button when confirmed', async () => {
    renderWithProviders(
      <PostingConfirmedStatus opp={opp({ postingState: 'confirmed' })} onRefetch={() => {}} />,
    );
    expect(await screen.findByText(/matched on the company's board/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refetch/i })).toBeInTheDocument();
  });

  it('confirms before refetching, and only calls onRefetch once confirmed', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <PostingConfirmedStatus
        opp={opp({ postingState: 'confirmed' })}
        onRefetch={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /refetch/i }));
    const dialog = await screen.findByRole('dialog', { name: /refetch this posting/i });
    expect(called).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: /refetch/i }));
    expect(called).toBe(1);
  });

  it('says the user’s own description is kept: a Refetch only checks the board (#812)', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <PostingConfirmedStatus
        opp={opp({ postingState: 'confirmed', descriptionIsUserWritten: true })}
        onRefetch={() => {}}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /refetch/i }));
    expect(
      await screen.findByText(/checks the company's board again; your description is kept/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/edited this description by hand/i)).not.toBeInTheDocument();
  });

  it('cancel leaves the description untouched: onRefetch never fires', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <PostingConfirmedStatus
        opp={opp({ postingState: 'confirmed' })}
        onRefetch={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /refetch/i }));
    const dialog = await screen.findByRole('dialog', { name: /refetch this posting/i });
    await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
    expect(called).toBe(0);
  });

  it('shows "Confirmed by you" and an Undo button for a user confirmation (issue #250)', async () => {
    renderWithProviders(
      <PostingConfirmedStatus
        opp={opp({ postingState: 'confirmed', postingStateDetail: 'user_confirmed' })}
        onRefetch={() => {}}
      />,
    );
    expect(await screen.findByText(/confirmed by you/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /undo/i })).toBeInTheDocument();
    // A board match never shows Undo: there is nothing of the user's own to take back.
    expect(screen.queryByText(/matched on the company's board/i)).not.toBeInTheDocument();
  });

  it('Undo calls onUndo directly, with no confirm step of its own', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <PostingConfirmedStatus
        opp={opp({ postingState: 'confirmed', postingStateDetail: 'user_confirmed' })}
        onRefetch={() => {}}
        onUndo={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /undo/i }));
    expect(called).toBe(1);
  });

  it('a board match offers no Undo: nothing of the user’s own to take back', async () => {
    renderWithProviders(
      <PostingConfirmedStatus opp={opp({ postingState: 'confirmed' })} onRefetch={() => {}} />,
    );
    await screen.findByRole('button', { name: /refetch/i });
    expect(screen.queryByRole('button', { name: /undo/i })).not.toBeInTheDocument();
  });
});

describe('RederiveFromCaptureAction (issue #264)', () => {
  it('shows nothing when there is no stored capture', async () => {
    renderWithProviders(
      <>
        <span data-testid="anchor" />
        <RederiveFromCaptureAction opp={opp({ hasCapturedPage: false })} onRederive={() => {}} />
      </>,
    );
    await screen.findByTestId('anchor');
    expect(screen.queryByRole('button', { name: /re-derive/i })).not.toBeInTheDocument();
  });

  it('offers the action whenever a capture is stored, regardless of posting state', async () => {
    renderWithProviders(
      <RederiveFromCaptureAction
        opp={opp({ hasCapturedPage: true, postingState: 'confirmed' })}
        onRederive={() => {}}
      />,
    );
    expect(
      await screen.findByRole('button', { name: /re-derive from capture/i }),
    ).toBeInTheDocument();
  });

  it('confirms before re-deriving, and only calls onRederive once confirmed', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <RederiveFromCaptureAction
        opp={opp({ hasCapturedPage: true })}
        onRederive={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    const dialog = await screen.findByRole('dialog', { name: /re-derive this description/i });
    expect(called).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: /^re-derive$/i }));
    expect(called).toBe(1);
  });

  it('warns specifically when the current description is the user’s own writing', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RederiveFromCaptureAction
        opp={opp({ hasCapturedPage: true, descriptionIsUserWritten: true })}
        onRederive={() => {}}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    expect(await screen.findByText(/edited this description by hand/i)).toBeInTheDocument();
  });

  it('warns specifically about overriding a user confirmation (issue #250)', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RederiveFromCaptureAction
        opp={opp({
          hasCapturedPage: true,
          postingState: 'confirmed',
          postingStateDetail: 'user_confirmed',
        })}
        onRederive={() => {}}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    expect(await screen.findByText(/confirmed this posting yourself/i)).toBeInTheDocument();
  });

  it('cancel leaves things untouched: onRederive never fires', async () => {
    const user = userEvent.setup();
    let called = 0;
    renderWithProviders(
      <RederiveFromCaptureAction
        opp={opp({ hasCapturedPage: true })}
        onRederive={() => {
          called += 1;
        }}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    const dialog = await screen.findByRole('dialog', { name: /re-derive this description/i });
    await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
    expect(called).toBe(0);
  });
});

describe('the Description card keeps a way to look the posting up', () => {
  it('offers the banner action once a description exists', async () => {
    // Before this branch the Find posting button rendered only while the description was
    // empty, which a capture makes permanently false.
    mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/find-posting': { outcome: 'none', candidates: [] },
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'the captured page text',
          postingState: 'needs_review',
          postingStateDetail: 'none_found',
        })}
      />,
    );
    expect(await screen.findByRole('button', { name: /look again/i })).toBeInTheDocument();
  });

  it('runs the search when the banner action is pressed', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/find-posting': { outcome: 'none', candidates: [] },
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'the captured page text',
          postingState: 'needs_review',
          postingStateDetail: 'ambiguous',
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /choose posting/i }));
    expect(
      calls.some((c) => c.method === 'POST' && c.path === '/opportunities/opp-1/find-posting'),
    ).toBe(true);
  });

  it('still offers Find posting on an opportunity with no description', async () => {
    mockApi({ 'GET /opportunities/opp-1/attachments': { items: [], total: 0 } });
    renderWithProviders(<DetailsPanel opp={opp()} />);
    expect(await screen.findByRole('button', { name: /find posting/i })).toBeInTheDocument();
  });

  it('offers Refetch on a confirmed opportunity, where the banner shows nothing (issue #255)', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/find-posting': { outcome: 'none', candidates: [] },
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'What We Do: cybercrime is growing.',
          postingState: 'confirmed',
        })}
      />,
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /refetch/i }));
    const dialog = await screen.findByRole('dialog', { name: /refetch this posting/i });
    await user.click(within(dialog).getByRole('button', { name: /refetch/i }));
    expect(await screen.findByText(/no close match on the board/i)).toBeInTheDocument();
    expect(
      calls.some((c) => c.method === 'POST' && c.path === '/opportunities/opp-1/find-posting'),
    ).toBe(true);
  });

  it('confirms a flagged posting from the banner (issue #250)', async () => {
    const user = userEvent.setup();
    const confirmed = opp({
      descriptionMd: 'the captured page text',
      postingState: 'confirmed',
      postingStateDetail: 'user_confirmed',
    });
    const { calls } = mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/posting/confirm': confirmed,
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'the captured page text',
          postingState: 'needs_review',
          postingStateDetail: 'none_found',
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /^confirm$/i }));
    expect(
      calls.some((c) => c.method === 'POST' && c.path === '/opportunities/opp-1/posting/confirm'),
    ).toBe(true);
    expect(await screen.findByText(/posting confirmed/i)).toBeInTheDocument();
  });

  it('offers Re-derive from capture whenever a capture is stored (issue #264)', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/posting/rederive': {
        outcome: 'capture_only',
        opportunity: opp({
          descriptionMd: 'derived from the stored capture',
          hasCapturedPage: true,
        }),
      },
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'What We Do: cybercrime is growing.',
          postingState: 'confirmed',
          hasCapturedPage: true,
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    const dialog = await screen.findByRole('dialog', { name: /re-derive this description/i });
    await user.click(within(dialog).getByRole('button', { name: /^re-derive$/i }));
    expect(
      calls.some((c) => c.method === 'POST' && c.path === '/opportunities/opp-1/posting/rederive'),
    ).toBe(true);
    expect(await screen.findByText(/re-derived from the capture/i)).toBeInTheDocument();
  });

  // #1010: the answer is about the description this page showed when it asked.
  describe('Re-derive names the description it asked about', () => {
    const SHOWN = 'What We Do: cybercrime is growing: café, 東京 🚀';
    const SAVED = 'What I wrote in the other tab.';
    const SENTENCE =
      "This opportunity's description changed since this page showed it, so nothing was changed. Check the description, then try again.";
    function Live() {
      const { data } = useOpportunity('opp-1');
      return data === undefined ? null : <DetailsPanel opp={data} />;
    }
    const rederives = (calls: ApiCall[]) =>
      calls.filter((c) => c.path === '/opportunities/opp-1/posting/rederive');
    const ask = async () => {
      await userEvent.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
      return await screen.findByRole('dialog', { name: /re-derive this description/i });
    };
    const yes = async (dialog: HTMLElement) =>
      await userEvent.click(within(dialog).getByRole('button', { name: /^re-derive$/i }));

    it.each([
      ['the description', SHOWN],
      ['no description', null],
    ])('%s: its fingerprint goes with the yes', async (_what, descriptionMd) => {
      const { calls } = mockApi({
        'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
        'POST /opportunities/opp-1/posting/rederive': { outcome: 'no_description_found' },
      });
      renderWithProviders(<DetailsPanel opp={opp({ descriptionMd, hasCapturedPage: true })} />);
      await yes(await ask());
      await waitFor(() => expect(rederives(calls)).toHaveLength(1));
      expect(rederives(calls)[0]?.body).toEqual({
        force: true,
        replaceDescription: sha256Hex(descriptionMd ?? ''),
      });
    });

    it('saved in another tab since: refused, said, and the current text shown', async () => {
      const before = opp({ descriptionMd: SHOWN, hasCapturedPage: true });
      let now = before;
      const { calls } = mockApi({
        'GET /opportunities/opp-1': () => now,
        'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
        'POST /opportunities/opp-1/posting/rederive': {
          status: 409,
          body: { error: { code: 'description_changed', message: SENTENCE } },
        },
      });
      renderWithProviders(<Live />);
      const dialog = await ask();
      now = { ...before, descriptionMd: SAVED, descriptionIsUserWritten: true };
      await yes(dialog);
      expect(await toastRegion().findByText(SENTENCE)).toBeInTheDocument();
      expect(await screen.findByText(SAVED)).toBeInTheDocument();
      expect(rederives(calls)[0]?.body).toMatchObject({ replaceDescription: sha256Hex(SHOWN) });
      // Asked again, it names the edit, and what it would replace.
      const again = await ask();
      expect(again).toHaveTextContent(/edited this description by hand/i);
      await yes(again);
      await waitFor(() => expect(rederives(calls)).toHaveLength(2));
      expect(rederives(calls)[1]?.body).toMatchObject({ replaceDescription: sha256Hex(SAVED) });
    });

    it('read again while it asks: the answer is still about what it showed', async () => {
      const before = opp({ descriptionMd: SHOWN, hasCapturedPage: true });
      let now = before;
      const { calls } = mockApi({
        'GET /opportunities/opp-1': () => now,
        'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
        'POST /opportunities/opp-1/posting/rederive': {
          status: 409,
          body: { error: { code: 'description_changed', message: SENTENCE } },
        },
      });
      const { queryClient } = renderWithProviders(<Live />);
      const dialog = await ask();
      now = { ...before, descriptionMd: SAVED, descriptionIsUserWritten: true };
      await act(() => queryClient.invalidateQueries({ queryKey: qk.opportunity('opp-1') }));
      expect(await screen.findByText(SAVED)).toBeInTheDocument();
      // Its words too: it does not start to speak of an edit it did not ask about.
      expect(dialog).not.toHaveTextContent(/edited this description by hand/i);
      await yes(dialog);
      await waitFor(() => expect(rederives(calls)).toHaveLength(1));
      expect(rederives(calls)[0]?.body).toMatchObject({ replaceDescription: sha256Hex(SHOWN) });
    });
  });

  // The text, or the state: another search or the user settled it meanwhile (#871).
  it('says that it was left as it is, when the posting or its description changed meanwhile', async () => {
    const user = userEvent.setup();
    const shown = opp({ descriptionMd: 'What it says.', hasCapturedPage: true });
    mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/posting/rederive': { outcome: 'left_alone', opportunity: shown },
    });
    renderWithProviders(<DetailsPanel opp={shown} />);
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    const dialog = await screen.findByRole('dialog', { name: /re-derive this description/i });
    await user.click(within(dialog).getByRole('button', { name: 'Re-derive' }));
    expect(
      await toastRegion().findByText(
        'The posting or its description changed while the board was being checked, so it was left as it is.',
      ),
    ).toBeInTheDocument();
  });

  it('says so, and changes nothing, when the capture carries no description', async () => {
    const user = userEvent.setup();
    mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/posting/rederive': { outcome: 'no_description_found' },
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'What We Do: cybercrime is growing.',
          postingState: 'confirmed',
          hasCapturedPage: true,
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /re-derive from capture/i }));
    const dialog = await screen.findByRole('dialog', { name: /re-derive this description/i });
    await user.click(within(dialog).getByRole('button', { name: /^re-derive$/i }));
    expect(await screen.findByText(/nothing to re-derive/i)).toBeInTheDocument();
    expect(screen.getByText('What We Do: cybercrime is growing.')).toBeInTheDocument();
  });

  it('undoes a user confirmation from the banner (issue #250)', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /opportunities/opp-1/attachments': { items: [], total: 0 },
      'POST /opportunities/opp-1/posting/unconfirm': opp({
        descriptionMd: 'the captured page text',
        postingState: 'needs_review',
        postingStateDetail: 'none_found',
      }),
    });
    renderWithProviders(
      <DetailsPanel
        opp={opp({
          descriptionMd: 'the captured page text',
          postingState: 'confirmed',
          postingStateDetail: 'user_confirmed',
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: /undo/i }));
    expect(
      calls.some((c) => c.method === 'POST' && c.path === '/opportunities/opp-1/posting/unconfirm'),
    ).toBe(true);
  });
});
