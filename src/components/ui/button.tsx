import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonStyles = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,translate] outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        destructive:
          "bg-destructive-solid text-white hover:bg-[color-mix(in_oklab,var(--destructive-solid),black_14%)] focus-visible:border-destructive focus-visible:ring-destructive/40 disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 dark:focus-visible:ring-destructive/50",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-8",
        "icon-xs":
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9",
      },
      /** A control a person taps on a phone: 44px below `sm`. Dense surfaces (grid cells, toolbars that fold) leave it off. */
      touch: {
        true: "",
        false: "",
      },
    },
    compoundVariants: [
      // 44px on a phone. Text sizes keep their width and grow in height; icon sizes become a 44px square.
      { touch: true, size: ["default", "xs", "sm", "lg"], className: "max-sm:h-11 max-sm:px-4" },
      { touch: true, size: ["icon", "icon-xs", "icon-sm", "icon-lg"], className: "max-sm:size-11" },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
      touch: false,
    },
  }
)

/**
 * The button classes, merged. A link styled as a button takes them raw, so the merge drops the base
 * `border-transparent` that the outline variant replaces.
 */
const buttonVariants = (...args: Parameters<typeof buttonStyles>) => cn(buttonStyles(...args))

/** No `title`: touch and keyboard never see one. `OffAction` says why an action is off, `TouchTip` explains one that works. */
function Button({
  className,
  variant = "default",
  size = "default",
  touch = false,
  ...props
}: Omit<ButtonPrimitive.Props, "title"> & VariantProps<typeof buttonStyles>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      className={buttonVariants({ variant, size, touch, className })}
      {...props}
    />
  )
}

export { Button, buttonVariants }
