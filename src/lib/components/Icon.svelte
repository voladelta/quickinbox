<script lang="ts">
	import './remix-icons.css';

	let {
		name,
		size = 18,
		class: className = ''
	}: {
		name: string;
		size?: number;
		class?: string;
	} = $props();
</script>

<i class="ri ri-{name} {className}" style="font-size: {size}px;" aria-hidden="true"></i>
