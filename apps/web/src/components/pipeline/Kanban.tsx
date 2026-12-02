import {
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardSensor,
  type KeyboardCodes,
  type UniqueIdentifier,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type ClientRect,
  type CollisionDetection,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { OPPORTUNITY_STAGES, type OpportunityStage } from '@opportun/core';
import { ChevronsLeftRight } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { toast } from '@/components/ui/toast';
import { subjectLabel, type StageFlow } from '@/components/stage/useStageFlow';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { isTerminal, stageLabel, type OpportunityView } from '@/lib/opportunities';
import { cn } from '@/lib/utils';
import {
  BOARD_GAP_CLASS,
  BOARD_SCROLLER_ATTR,
  boardCollision,
  boardKeyboardCoordinates,
  bringIntoView,
  keyboardFirst,
  type KeyboardStep,
} from './boardKeyboard';
import { reorderColumn } from './reorder';
import { CardPreview, KanbanCard } from './KanbanCard';

/** The stages a move waits on the reason dialog for (useStageFlow's request). */
const needsReason = (stage: OpportunityStage) => stage === 'closed' || stage === 'dismissed';

const START_WITH_SPACE_ONLY: KeyboardCodes = {
  start: [KeyboardCode.Space],
  cancel: [KeyboardCode.Esc],
  end: [KeyboardCode.Space, KeyboardCode.Enter],
};

export interface BoardColumn {
  stage: OpportunityStage;
  items: OpportunityView[];
  collapsed: boolean;
}

function Column(props: {
  column: BoardColumn;
  onToggle: (stage: OpportunityStage) => void;
  /** Expanded, it may be narrower than its width, down to 10rem (#997). */
  shrinks: boolean;
  /** The column whose Expand or Collapse was last pressed, until its new control has focus. */
  toggled: MutableRefObject<OpportunityStage | null>;
  children: ReactNode;
}) {
  const { stage, items, collapsed } = props.column;
  const { setNodeRef, isOver } = useDroppable({ id: stage });
  const name = stageLabel(stage);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // The control pressed unmounts when the column re-renders, and focus fell to the page body
  // (#475). Once this column has re-rendered, its other control takes focus. Only the column
  // that was toggled acts, so no other re-render moves focus.
  useLayoutEffect(() => {
    if (props.toggled.current !== stage) return;
    props.toggled.current = null;
    // The end columns' own area may have to scroll to show the column, and on a phone, where the
    // column is wider than the area, to show its control and the ring around it (#902).
    if (isTerminal(stage)) {
      bringIntoView(toggleRef.current?.closest('section'));
      toggleRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    toggleRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed]);
  const toggle = () => {
    props.toggled.current = stage;
    props.onToggle(stage);
  };
  return (
    <section
      ref={setNodeRef}
      aria-label={`${name} column`}
      className={cn(
        'flex flex-col gap-2 rounded-xl border bg-muted/60 p-2 transition-colors',
        collapsed ? 'w-14 shrink-0 items-center' : 'w-72',
        !collapsed && (props.shrinks ? 'min-w-40' : 'shrink-0'),
        isOver && 'border-primary bg-accent',
      )}
    >
      {collapsed ? (
        <button
          ref={toggleRef}
          type="button"
          aria-label={`Expand ${name} (${items.length})`}
          aria-expanded="false"
          onClick={toggle}
          className="flex flex-1 cursor-pointer flex-col items-center gap-2 rounded-md py-2 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronsLeftRight className="size-4" aria-hidden="true" />
          <span className="[writing-mode:vertical-rl]">{name}</span>
          <span className="tabular-nums">{items.length}</span>
        </button>
      ) : (
        <>
          <header className="flex items-center justify-between px-1 pt-1">
            <h2 className="text-sm font-semibold">
              {name}{' '}
              <span className="font-normal text-muted-foreground tabular-nums">{items.length}</span>
            </h2>
            {/* #138: a raw <button>, not the Button component, so it is wrapped directly
                rather than through IconButton, which would pull in Button's own sizing. */}
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  ref={toggleRef}
                  type="button"
                  aria-label={`Collapse ${name}`}
                  aria-expanded="true"
                  onClick={toggle}
                  className="scroll-mx-2 cursor-pointer rounded-sm p-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronsLeftRight className="size-4" aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent>Collapse {name}</TooltipContent>
            </Tooltip>
          </header>
          <div className="flex min-h-24 flex-col gap-2">{props.children}</div>
        </>
      )}
    </section>
  );
}

/**
 * Columns are stages; a card dropped on a column (or on another card in a different column)
 * asks the stage flow to move it. A card dropped on another card in its OWN column reorders
 * within it instead (issue #240) -- disabled while a text filter can be hiding siblings that
 * would otherwise get a say in where it lands (reorderDisabled).
 */
export function Kanban(props: {
  columns: BoardColumn[];
  flow: StageFlow;
  selectedId: string | null;
  nextDue: ReadonlyMap<string, number>;
  onSelect: (id: string) => void;
  onToggleColumn: (stage: OpportunityStage) => void;
  onReorder: (changes: { id: string; sortOrder: number }[]) => void;
  reorderDisabled: boolean;
  stageOf: (opp: OpportunityView) => OpportunityStage;
}) {
  // For the keyboard getter (#475): the columns in on-screen order, and a droppable's column.
  const order = useRef<readonly string[]>([]);
  const columnOfId = useRef<(id: UniqueIdentifier) => string | undefined>(() => undefined);
  // Where a keyboard drag is (#886): shared by the getter and the collision.
  const [step] = useState<KeyboardStep>(() => ({ at: null, column: null }));
  // A pointer drop is decided by the release (#979). dnd-kit drops on what React last rendered of the
  // moves, and React renders a move in a task of its own, which the release can come before: on a
  // loaded host, in WebKit more than Chromium, or for a drag of a single move, which dnd-kit does not
  // count. So the release's point is kept, and the board's own rule is run on it, on the rectangles
  // as they are then. A keyboard drop is where its last key put it, as before.
  const lastCollision = useRef<Parameters<CollisionDetection>[0] | null>(null);
  const released = useRef<{ x: number; y: number } | null>(null);
  const byPointer = useRef(false);
  const [collision] = useState<CollisionDetection>(() => {
    const rule = keyboardFirst(step, (id) => columnOfId.current(id));
    const detect: CollisionDetection = (args) => {
      lastCollision.current = args;
      return rule(args);
    };
    return detect;
  });
  useEffect(() => {
    // Capture, on the window: before dnd-kit's own listener ends the drag.
    const onUp = (e: PointerEvent) => {
      released.current = { x: e.clientX, y: e.clientY };
    };
    addEventListener('pointerup', onUp, { capture: true });
    return () => removeEventListener('pointerup', onUp, { capture: true });
  }, []);
  /** What a drop lands on: one answer for the drop and its words. */
  const droppedOn = (over: { id: UniqueIdentifier } | null): UniqueIdentifier | undefined => {
    const at = released.current;
    const args = lastCollision.current;
    if (!byPointer.current || at === null || args === null) return over?.id;
    const droppableRects = new Map<UniqueIdentifier, ClientRect>();
    for (const c of args.droppableContainers) {
      const node = c.node.current;
      if (node === null) continue;
      // A plain rectangle, as dnd-kit measures one: a DOMRect's sides are getters, which the board's
      // rule, spreading a rectangle to clip it, would not copy.
      const { top, left, right, bottom, width, height } = node.getBoundingClientRect();
      droppableRects.set(c.id, { top, left, right, bottom, width, height });
    }
    // The card follows the pointer: where it was drawn, moved as far as the pointer has since.
    const from = args.pointerCoordinates ?? at;
    const dx = at.x - from.x;
    const dy = at.y - from.y;
    const r = args.collisionRect;
    const collisionRect = {
      ...r,
      left: r.left + dx,
      right: r.right + dx,
      top: r.top + dy,
      bottom: r.bottom + dy,
    };
    return boardCollision({ ...args, pointerCoordinates: at, droppableRects, collisionRect })[0]
      ?.id;
  };
  const place = (at: UniqueIdentifier | null) => {
    step.at = at;
    step.column = at === null ? null : (columnOfId.current(at) ?? null);
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    // Space only to pick up (issue #240): the default also starts a drag on Enter, which
    // collides with this app's own Enter-opens-the-selected-card convention (useHotkeys
    // below, and every other screen in ShortcutsOverlay) for a card that merely has focus.
    // Left and Right step through the columns in on-screen order, collapsed rails included
    // (#475); Up and Down stay dnd-kit's sortable steps. Read through refs, as the sensor keeps
    // the getter it was given.
    useSensor(KeyboardSensor, {
      coordinateGetter: boardKeyboardCoordinates(
        () => order.current,
        (id) => columnOfId.current(id),
        step,
      ),
      keyboardCodes: START_WITH_SPACE_ONLY,
    }),
  );
  const toggled = useRef<OpportunityStage | null>(null);
  // A toggle that changed its column has been consumed by then (the column's layout effect runs
  // earlier in the same commit). One that changed nothing on screen, such as Collapse on a column
  // the stage filter holds open, is cleared here, so a later change to that column for another
  // reason does not take focus (#508). Every press re-renders the board, so this always runs.
  useEffect(() => {
    toggled.current = null;
  });
  const [activeId, setActiveId] = useState<string | null>(null);
  /**
   * What the reason dialog's answer did to a dragged card (#432), for the board's own polite live
   * region: dnd-kit speaks only drag events, and the dialog ends after the drag has.
   */
  const [outcome, setOutcome] = useState('');
  const byId = new Map(props.columns.flatMap((c) => c.items.map((o) => [o.id, o] as const)));
  const active = activeId === null ? undefined : byId.get(activeId);

  const nameOf = (id: string | number) => {
    const opp = byId.get(String(id));
    return opp ? subjectLabel(opp) : 'Opportunity';
  };
  /** A drop target is either a column itself or another card; either way, name its column. */
  const columnOf = (id: string | number | undefined) => {
    const stage = OPPORTUNITY_STAGES.find((s) => s === id);
    const resolved = stage ?? (id === undefined ? undefined : props.stageOf(byId.get(String(id))!));
    return resolved ? `the ${stageLabel(resolved)} column` : 'no column';
  };
  /** What dropping the active card on `overId` does: one answer for the drop and its words. */
  type Drop =
    | { kind: 'none' }
    | { kind: 'stage'; opp: OpportunityView; from: OpportunityStage; to: OpportunityStage }
    | { kind: 'reorder'; opp: OpportunityView; over: OpportunityView; stage: OpportunityStage };
  const dropOf = (activeId: string | number, overId: string | number | undefined): Drop => {
    const opp = byId.get(String(activeId));
    if (opp === undefined || overId === undefined) return { kind: 'none' };
    const from = props.stageOf(opp);
    // Dropped on the column itself (an empty column, or outside any card): a stage move.
    const column = OPPORTUNITY_STAGES.find((s) => s === String(overId));
    if (column !== undefined) {
      return column === from ? { kind: 'none' } : { kind: 'stage', opp, from, to: column };
    }
    const over = byId.get(String(overId));
    if (over === undefined) return { kind: 'none' };
    const to = props.stageOf(over);
    // Dropped on a card in a different column: still a stage move, not a rank within it --
    // the destination appends it at the bottom server-side regardless of drop position.
    if (to !== from) return { kind: 'stage', opp, from, to };
    return { kind: 'reorder', opp, over, stage: from };
  };
  const REORDER_OFF = 'Clear the search to drag cards within a column.';
  /**
   * Why this drop changes nothing, in the words its message uses, or null when it goes ahead.
   * A drop the board refuses is announced as not moved, never as "dropped on" (#413): the
   * screen reader hears the same reason the toast shows.
   */
  const refusedDrop = (drop: Drop): string | null => {
    if (drop.kind === 'stage')
      return props.flow.refusal({ ...drop.opp, stage: drop.from }, drop.to);
    if (drop.kind === 'reorder' && props.reorderDisabled) return REORDER_OFF;
    return null;
  };
  const announcements: Announcements = {
    onDragStart: ({ active: a }) => `Picked up ${nameOf(a.id)}.`,
    onDragOver: ({ active: a, over }) => `${nameOf(a.id)} is over ${columnOf(over?.id)}.`,
    onDragEnd: ({ active: a, over: rendered }) => {
      const over = droppedOn(rendered);
      const drop = dropOf(a.id, over);
      const refused = refusedDrop(drop);
      if (refused !== null) return `${nameOf(a.id)} was not moved. ${refused}`;
      // Closed and Dismissed open the reason dialog: nothing has moved yet, and cancelling
      // leaves it where it is (#432). The outcome is spoken later, in the board's own region.
      if (drop.kind === 'stage' && needsReason(drop.to)) {
        return `${nameOf(a.id)} is waiting for a reason to move to ${columnOf(over)}. Choose one in the dialog, or cancel to leave it where it is.`;
      }
      return `${nameOf(a.id)} was dropped on ${columnOf(over)}.`;
    },
    onDragCancel: ({ active: a }) => `Moving ${nameOf(a.id)} was cancelled.`,
  };

  function onDragEnd(e: DragEndEvent) {
    place(null);
    setActiveId(null);
    const drop = dropOf(e.active.id, droppedOn(e.over));
    if (drop.kind === 'stage') {
      const { opp, to } = drop;
      props.flow.request({ ...opp, stage: drop.from }, to, (moved) =>
        setOutcome(
          moved
            ? `${subjectLabel(opp)} moved to the ${stageLabel(to)} column.`
            : `${subjectLabel(opp)} was not moved.`,
        ),
      );
      return;
    }
    if (drop.kind !== 'reorder') return;
    if (props.reorderDisabled) {
      toast({ title: 'Reordering is off while filtering', description: REORDER_OFF });
      return;
    }
    const column = props.columns.find((c) => c.stage === drop.stage);
    if (column === undefined) return;
    const ids = column.items.map((o) => o.id);
    const fromIndex = ids.indexOf(drop.opp.id);
    const toIndex = ids.indexOf(drop.over.id);
    if (fromIndex === -1 || toIndex === -1) return;
    const currentSortOrder = new Map(column.items.map((o) => [o.id, o.sortOrder] as const));
    const changes = reorderColumn(ids, fromIndex, toIndex, currentSortOrder);
    if (changes.length > 0) props.onReorder(changes);
  }

  // Closed and dismissed sit outside the chain's scrolling area, so one of them is always on screen
  // as a drop target. Both expanded can be wider than a narrow board (#902): the chain then keeps a
  // whole column (or, on a phone, what two rails would leave it), and they scroll in an area of their
  // own beside it. One expanded is wider than a phone's board (#997): the chain then keeps 7rem (or
  // what is left), and the expanded one gives way down to 10rem beside the other's rail. With room
  // for all, nothing gives way.
  const chain = props.columns.filter((c) => !isTerminal(c.stage));
  const terminal = props.columns.filter((c) => isTerminal(c.stage));
  const bothExpanded = terminal.length > 1 && terminal.every((c) => !c.collapsed);
  const oneExpanded = !bothExpanded && terminal.some((c) => !c.collapsed);

  const renderColumn = (column: BoardColumn) => (
    <Column
      key={column.stage}
      column={column}
      onToggle={props.onToggleColumn}
      shrinks={oneExpanded && isTerminal(column.stage)}
      toggled={toggled}
    >
      <SortableContext items={column.items.map((o) => o.id)} strategy={verticalListSortingStrategy}>
        {column.items.map((opp) => (
          <KanbanCard
            key={opp.id}
            opp={{ ...opp, stage: column.stage }}
            selected={props.selectedId === opp.id}
            dueAt={props.nextDue.get(opp.id)}
            flow={props.flow}
            onSelect={props.onSelect}
          />
        ))}
      </SortableContext>
      {column.items.length === 0 ? (
        <p className="px-1 py-4 text-center text-xs text-muted-foreground">Drop here</p>
      ) : null}
    </Column>
  );

  order.current = [...chain, ...terminal].map((c) => c.stage);
  columnOfId.current = (id) => {
    const stage = OPPORTUNITY_STAGES.find((s) => s === id);
    if (stage !== undefined) return stage;
    const opp = byId.get(String(id));
    return opp === undefined ? undefined : props.stageOf(opp);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      accessibility={{ announcements }}
      onDragStart={(e) => {
        // A keyboard drag is over its own card until an arrow moves it (#886): at a narrow width
        // the card's centre can be under a pinned column, however the board is scrolled.
        place(e.activatorEvent instanceof KeyboardEvent ? e.active.id : null);
        byPointer.current = !(e.activatorEvent instanceof KeyboardEvent);
        released.current = null;
        // A keyboard drag starts with its card in view (#833, qa): a card at the end of a chain
        // column the pinned terminal columns cover (an expanded Dismissed hides the end of Offer)
        // is scrolled into the board's area, so it is over its own column, and announced there.
        if (
          e.activatorEvent instanceof KeyboardEvent &&
          e.activatorEvent.target instanceof Element
        ) {
          e.activatorEvent.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
        setActiveId(String(e.active.id));
        // Emptied on each drag, so the same outcome twice in a row is spoken twice.
        setOutcome('');
      }}
      onDragCancel={() => {
        place(null);
        setActiveId(null);
      }}
      onDragEnd={onDragEnd}
    >
      <div className={cn('flex items-start', BOARD_GAP_CLASS)}>
        {chain.length > 0 ? (
          <div
            className={cn(
              'flex min-w-0 flex-1 items-start overflow-x-auto pb-4',
              BOARD_GAP_CLASS,
              // eslint-disable-next-line opportun/no-arbitrary-width -- a column's width (w-72), or what two rails and their gaps (8.5rem) leave of a phone's: no token says either
              bothExpanded && 'min-w-[min(18rem,calc(100%-8.5rem))]',
              // eslint-disable-next-line opportun/no-arbitrary-width -- 7rem, or what a 10rem column, a rail and their gaps (15rem) leave of a phone's: no token says either
              oneExpanded && 'min-w-[min(7rem,calc(100%-15rem))]',
            )}
            {...{ [BOARD_SCROLLER_ATTR]: '' }}
          >
            {chain.map(renderColumn)}
          </div>
        ) : null}
        {terminal.length > 0 ? (
          <div
            className={cn(
              'flex items-start pb-4',
              BOARD_GAP_CLASS,
              // Each fits the area, less the gap and a sliver of the other one (the sign that there
              // is one, where scrollbars do not show), down to 10rem.
              bothExpanded
                ? // eslint-disable-next-line opportun/no-arbitrary-width -- the area's width less the gap and the sliver (1.25rem): no token says it
                  'min-w-0 overflow-x-auto *:max-w-[calc(100%-1.25rem)] *:min-w-40'
                : oneExpanded
                  ? 'min-w-0'
                  : 'shrink-0',
            )}
            {...{ [BOARD_SCROLLER_ATTR]: '' }}
          >
            {terminal.map(renderColumn)}
          </div>
        ) : null}
      </div>
      {/* The overlay follows the pointer above every scroll container. */}
      <DragOverlay dropAnimation={null}>
        {active ? <CardPreview opp={{ ...active, stage: props.stageOf(active) }} /> : null}
      </DragOverlay>
      <div role="status" aria-live="polite" className="sr-only" data-testid="board-announcement">
        {outcome}
      </div>
    </DndContext>
  );
}
