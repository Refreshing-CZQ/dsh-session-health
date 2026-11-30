window.__ModuleLoader__.load({
  id: '@zching_chen_/dsh-session-health',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const COLORS = {
      green: '#30a46c',
      yellow: '#f5a524',
      red: '#e5484d',
    }

    function HealthLight({ useProjection }) {
      const view = useProjection('sessionHealth')
      if (!view) return null
      const color = COLORS[view.level] ?? COLORS.green
      return h(
        'div',
        {
          title: view.detail,
          'aria-label': `${view.level}: ${view.label}`,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            marginLeft: 10,
            padding: 0,
            fontFamily: 'inherit',
            fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
            lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
            fontVariantNumeric: 'tabular-nums',
            color: 'var(--dsw-alias-label-tertiary, #8b8b8b)',
            whiteSpace: 'nowrap',
            userSelect: 'none',
          },
        },
        h('span', {
          'aria-hidden': true,
          style: {
            display: 'inline-block',
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: color,
            boxShadow: `0 0 0 2px ${color}33`,
            flex: 'none',
          },
        }),
        h('span', null, view.label),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'session-health',
              order: 2,
            },
            HealthLight,
          ),
        )
      },
    }
  },
})
